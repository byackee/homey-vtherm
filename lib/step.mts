/**
 * Réducteur racine d'un VTherm.
 *
 * Ce n'est PAS « un cycle » : c'est un pas de machine à états sur un instantané du monde à
 * l'instant T. L'ordonnanceur l'appelle périodiquement, mais un changement de consigne, une
 * nouvelle mesure ou une ouverture de fenêtre l'appellent exactement de la même façon. Rien ici ne
 * suppose qu'un temps donné s'est écoulé depuis l'appel précédent, et rien ne suppose qu'il y aura
 * un appel suivant : un pas qui a besoin d'être rappelé le DIT, en retournant `wakeUpAtMs`.
 *
 * Pur : aucune référence à Homey, aucune lecture d'horloge, aucune minuterie, aucune mutation des
 * arguments. `state` et `inputs` sont lus, jamais écrits ; le pas suivant est un objet neuf.
 */

import type {
  CentralMode, Demand, EffectiveState, Preset, Reading, StateContext,
  VThermConfig, VThermEvent, VThermInputs, VThermLastWrite, VThermOutputs, VThermState,
  VThermWarning, WindowMemento, WindowPhase,
} from './types.mjs';
import {
  DEFAULT_PREHEAT_MAX_LEAD_MIN, SETPOINT_MAX, SETPOINT_MIN, SETPOINT_STEP, DEVICE_TEMP_COMPENSATION_MAX,
} from './constants.mjs';
import { stepDutyCycle } from './dutyCycle.mjs';
import { computeOnPercent } from './tpi.mjs';
import { computeOpeningDegree } from './openingDegree.mjs';
import { computeOffset, resolveRegulationParams } from './selfRegulation.mjs';
import { updateSlope } from './slope.mjs';
import { stepWindow } from './windowDetector.mjs';
import { evaluateSafety } from './safety.mjs';
import { createMotionState, resolveSetpoint, updateMotion } from './presetResolver.mjs';
import { resolveStateLabel } from './stateLabel.mjs';
import { stepEpisode, stepPreheatTargets } from './preheat.mjs';
import { shouldWrite, type LastWrite, type WriteOptions } from './writePolicy.mjs';

export type {
  Demand, Reading, VThermConfig, VThermEvent, VThermInputs, VThermOutputs,
} from './types.mjs';

const MS_PER_MINUTE = 60_000;

// --- Outils locaux ----------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, precision: number): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

/**
 * Toute consigne qui part vers un émetteur passe par ici : bornée puis alignée sur le pas de 0,5 °C
 * (SPEC §2.3, et pas natif de la TRVZB). Aligner AVANT la déduplication est ce qui rend celle-ci
 * fiable : sans ça, 19,0001 et 19,0002 seraient deux écritures distinctes vers un appareil qui les
 * arrondirait de toute façon à la même valeur.
 */
export function toEmitterSetpoint(value: number): number {
  const bounded = clamp(value, SETPOINT_MIN, SETPOINT_MAX);
  return roundTo(Math.round(bounded / SETPOINT_STEP) * SETPOINT_STEP, 2);
}

/**
 * Compensation par la mesure de l'émetteur (SPEC §5.2bis) : `T_tête − T_pièce`, bornée.
 *
 * Une tête régule sur SON thermomètre, posé contre le radiateur. Lui envoyer `cible + (T_tête −
 * T_pièce)`, c'est lui faire viser exactement la cible côté pièce : l'écart qu'elle voit entre sa
 * consigne et sa mesure devient `cible − T_pièce`, l'erreur de la PIÈCE. Sa propre boucle — qu'elle
 * soit tout-ou-rien ou proportionnelle — travaille alors sur la bonne grandeur, sans tâtonnement de
 * l'intégrale, et sans dépendre d'une température extérieure.
 *
 * Indépendante de l'auto-régulation et du capteur extérieur : c'est une mesure, pas un modèle. Elle
 * s'ajoute à l'offset quand il y en a un, comme `auto_regulation_use_device_temp` chez VT.
 *
 * Zéro dès que la lecture manque ou est périmée : la consigne retombe alors sur le calcul d'avant,
 * jamais sur une valeur inventée.
 */
function deviceTempCompensation(config: VThermConfig, inputs: VThermInputs, roomTemp: number): number {
  if (config.useDeviceTemp !== true) return 0;
  const local = usableNumber(inputs.emitterLocalTemp ?? null);
  if (local === null) return 0;
  return clamp(local.value - roomTemp, -DEVICE_TEMP_COMPENSATION_MAX, DEVICE_TEMP_COMPENSATION_MAX);
}

/**
 * Une lecture n'est exploitable que fraîche ET finie. Le `Number.isFinite` n'est pas de la
 * paranoïa : une capability Homey absente se lit `null`, et un `null` arithmétique vaut 0 — une
 * pièce à 0 °C ferait s'ouvrir la vanne en grand.
 */
function usableNumber(reading: Reading<number> | null): Reading<number> | null {
  if (reading === null || reading.stale || !Number.isFinite(reading.value)) return null;
  return reading;
}

function usableBoolean(reading: Reading<boolean> | null): boolean | null {
  if (reading === null || reading.stale || typeof reading.value !== 'boolean') return null;
  return reading.value;
}

/**
 * L'état rapporté par UNE tête, pour la détection de divergence.
 *
 * Le repli sur l'agrégat n'a lieu que sur un émetteur unique — là où l'agrégat EST la tête. Sur un
 * groupe, une tête qui ne rapporte rien rend `null` : mieux vaut ne pas détecter une divergence
 * que d'en inventer une sur l'état d'un radiateur voisin.
 */
function headState(
  inputs: VThermInputs,
  index: number,
  aggregate: boolean | null,
  headCount: number,
): boolean | null {
  const heads = inputs.emitterHeatingHeads;
  if (heads !== undefined && index < heads.length) return usableBoolean(heads[index] ?? null);
  return headCount === 1 && index === 0 ? aggregate : null;
}

/**
 * Fusionne les commandes de ce pas dans la mémoire d'écriture, tête par tête.
 *
 * Une tête qui n'a rien reçu garde ce qu'elle avait : c'est ce qui fait qu'une bascule commandée il
 * y a dix minutes ne redevient pas « jamais commandée » au pas suivant, ce qui forcerait une
 * réécriture perpétuelle sur tout le groupe.
 */
function mergeSwitchWrites(
  previous: readonly (boolean | null)[],
  commanded: readonly (boolean | null)[] | null,
): readonly (boolean | null)[] {
  if (commanded === null) return previous;
  return commanded.map((value, index) => value ?? previous[index] ?? null);
}

/** Phases où la détection d'ouverture est confirmée, indépendamment du bypass. */
function isDetectedOpen(phase: WindowPhase): boolean {
  return phase === 'open' || phase === 'pending_close';
}

// --- Réducteur --------------------------------------------------------------

export function stepVTherm(
  state: VThermState,
  inputs: VThermInputs,
  config: VThermConfig,
  nowMs: number,
): { outputs: VThermOutputs; nextState: VThermState } {
  const { persistent, volatile } = state;

  // === 1. Normalisation des lectures (table de replis, PLAN lot 2) ==========
  //
  // Chaque repli est une décision de sûreté écrite une fois pour toutes, ici et nulle part ailleurs.

  const roomReading = usableNumber(inputs.roomTemp);
  const roomTemp = roomReading === null ? null : roomReading.value;
  const roomSensorMute = roomTemp === null;

  const outdoorReading = usableNumber(inputs.outdoorTemp);
  // Capteur extérieur muet : terme `coefExt` mis à 0 (SPEC §4), et non une valeur inventée.
  const outdoorTemp = outdoorReading === null ? null : outdoorReading.value;

  // Contact de fenêtre périmé : traité FERMÉ. Un « ouvert » périmé couperait la chauffe
  // indéfiniment et gèlerait le logement — le repli dangereux est ici l'inverse de l'intuition.
  const sensorOpen = inputs.windowContact === null
    ? null
    : (inputs.windowContact.stale ? false : inputs.windowContact.value);

  // Mouvement et présence muets : repli sur « présent, sans mouvement », c'est-à-dire la consigne
  // la plus conservatrice qui ne laisse pas un logement occupé sans chauffage.
  const motionRaw = usableBoolean(inputs.motion) ?? false;
  const presence = inputs.presence === null ? null : (usableBoolean(inputs.presence) ?? true);

  const emitterHeating = usableBoolean(inputs.emitterHeating);

  // === 2. Pente de température (volatile) ==================================
  //
  // Horodatée sur la MESURE et non sur `nowMs` : deux pas successifs sur la même lecture ne doivent
  // pas fabriquer une pente nulle, ils doivent ne rien changer du tout. `updateSlope` neutralise
  // déjà un delta nul, ce qui rend l'appel idempotent.

  let slopeState = volatile.slope;
  let slopePerHour: number | null;
  if (roomReading !== null) {
    const result = updateSlope(slopeState, roomReading.value, roomReading.atMs, config.slope);
    slopeState = result.nextState;
    slopePerHour = result.slopePerHour;
  } else {
    // Capteur muet : la dernière pente connue est conservée telle quelle, pas remise à zéro.
    slopePerHour = slopeState.slope;
  }

  // === 3. Mouvement (volatile) =============================================

  const motionState = config.motion.enabled
    ? updateMotion(volatile.motion, motionRaw, config.motion, nowMs)
    : createMotionState();

  // === 3bis. Fenêtre, mode central, préchauffe =============================
  //
  // La fenêtre et le mode central viennent AVANT la résolution du preset : la préchauffe en a
  // besoin pour décider s'il faut anticiper, et ni l'un ni l'autre ne dépend du preset. Le mémento
  // fenêtre, qui lit le preset résolu, reste plus bas (§12).

  const windowResult = stepWindow(
    persistent.window,
    { sensorOpen, slopePerHour, bypass: inputs.windowBypass },
    config.window,
    nowMs,
  );
  // La détection suit le capteur même sous bypass ; seule son ACTION est neutralisée. Les
  // déclencheurs Flow « fenêtre ouverte/fermée » suivent donc la détection, pas l'action.
  const windowDetected = isDetectedOpen(windowResult.nextState.phase);

  const centralMode: CentralMode = config.useCentralMode ? inputs.centralMode : 'auto';
  const centralOverride = centralMode !== 'auto';

  /*
   * Préchauffe (SPEC §14). La bascule se fait ICI, avant `resolveSetpoint` : placée après, le pas
   * qui bascule aurait régulé, publié et annoncé l'ANCIEN preset, et la vraie préchauffe n'aurait
   * commencé qu'un cycle plus tard.
   *
   * Pas d'anticipation quand rien ne chaufferait de toute façon — éteint, fenêtre, mode central
   * coupé ou hors-gel, capteur muet : la cible bascule alors à son heure exacte, et l'arbitrage
   * ci-dessous décide comme pour n'importe quel changement de preset.
   */
  const preheatMaxLeadMin = config.preheatMaxLeadMin ?? DEFAULT_PREHEAT_MAX_LEAD_MIN;
  // La consigne CHOISIE avant toute bascule : seule une cible qui la relève s'anticipe. Résolue en
  // présence, comme la température de la cible : comparer un Confort-absence de 18 °C à un Éco de
  // 19 °C ferait passer la nuit une baisse pour une hausse, et quitterait le Confort en avance.
  const chosenBeforePreheat = resolveSetpoint({
    preset: persistent.preset,
    manualSetpoint: persistent.manualSetpoint,
    presetTemps: config.presetTemps,
    awayTemps: config.awayTemps,
    presence: null,
    motion: config.motion,
    motionState,
    timedPreset: persistent.timedPreset,
  }, nowMs).setpoint;
  const mayAnticipate = inputs.onoff && !windowResult.active
    && centralMode !== 'stopped' && centralMode !== 'frost';
  const preheat = stepPreheatTargets({
    targets: persistent.preheatTargets,
    learning: persistent.preheatLearning,
    roomTemp: mayAnticipate ? roomTemp : null,
    currentSetpoint: chosenBeforePreheat,
    presetTemps: config.presetTemps,
    maxLeadMin: preheatMaxLeadMin,
    outdoorTemp,
  }, nowMs);

  // Une bascule vaut un `set_preset` : preset durable, preset temporisé annulé — même un boost
  // temporisé en cours. Deux états qui se contredisent rendraient la consigne inexplicable.
  //
  // Thermostat éteint : la cible est consommée sans toucher au preset. Un thermostat coupé pour
  // l'été dont le Flow quotidien tourne encore n'a pas à voir son preset réécrit chaque matin.
  const applied = preheat.fired !== null && inputs.onoff ? preheat.fired : null;
  const basePreset: Preset = applied === null ? persistent.preset : applied.preset;
  const baseTimedPreset = applied === null ? persistent.timedPreset : null;

  // === 4. Résolution du preset =============================================
  //
  // Calculée AVANT les priorités qui peuvent l'écraser, pour trois raisons : le preset affiché ne
  // change pas sous l'effet d'une fenêtre ou d'une absence (SPEC §6.3 et §7), l'expiration d'un
  // preset temporisé doit être constatée même quand le mode central prend la main, et le mémento
  // fenêtre a besoin de la consigne telle qu'elle était avant l'action.

  const presetResult = resolveSetpoint({
    preset: basePreset,
    manualSetpoint: persistent.manualSetpoint,
    presetTemps: config.presetTemps,
    awayTemps: config.awayTemps,
    presence,
    motion: config.motion,
    motionState,
    timedPreset: baseTimedPreset,
  }, nowMs);

  let preset: Preset = basePreset;
  let timedPreset = baseTimedPreset;
  if (presetResult.timedExpired && timedPreset !== null) {
    preset = timedPreset.previous;
    timedPreset = null;
  }
  const displayedPreset: Preset = timedPreset !== null ? timedPreset.preset : preset;

  // === 7. Arbitrage : consigne effective et autorisation de chauffe ========
  //
  // Correction du pseudo-code SPEC §3, qui « sort » sur tout mode central non-`auto` et sur toute
  // fenêtre confirmée. C'est faux dans trois cas sur quatre :
  //  - `heat_only` interdit seulement le refroidissement (sans objet en v1, pas de mode clim) et
  //    continue de réguler ; sortir gèlerait toute la régulation du logement ;
  //  - `frost` force la consigne hors-gel puis CONTINUE de réguler vers 7 °C ;
  //  - les actions fenêtre `frost` et `eco` changent la consigne sans changer le preset (SPEC §6.3)
  //    et exigent donc que la régulation s'exécute ensuite.
  // Seuls `stopped`, l'arrêt utilisateur et les actions `turn_off`/`fan_only` suppriment la chauffe.

  const frostTemp = config.presetTemps.frost;
  let effectiveSetpoint = presetResult.setpoint;
  let heatSuppressed = false;
  /*
   * Vrai dès qu'une DÉCISION a abaissé la consigne — arrêt, mode central, action fenêtre.
   *
   * Distinct de `heatSuppressed`, qui ne couvre que les cas où la chauffe est franchement coupée.
   * `frost` et `eco` ne coupent pas : ils abaissent la consigne et laissent la régulation tourner.
   * Le mode sécurité, lui, ne consulte que `roomTemp === null` — il ne regardait donc pas du tout
   * ces deux cas-là, et remontait une pièce à sa consigne de secours par-dessus un hors-gel de
   * vacances ou une fenêtre ouverte, chaudière comprise, pendant que la tuile affichait `central`
   * ou `window`. La table de `stateLabel.mts` encode pourtant la bonne priorité : le chemin
   * d'action ne la respectait pas.
   */
  let setpointLowered = false;

  if (!inputs.onoff) {
    // SPEC muette sur ce point — comportement décidé ici : consigne hors-gel ET vanne fermée.
    // Éteindre sans envoyer de consigne laisserait la vanne sur sa dernière valeur, donc un
    // radiateur ouvert sur un thermostat affiché « éteint ».
    effectiveSetpoint = frostTemp;
    heatSuppressed = true;
    setpointLowered = true;
  } else if (centralOverride) {
    // Le mode central prime sur la fenêtre : c'est une décision de logement, elle ne se laisse pas
    // renverser par un capteur de pièce (SPEC §2.3, priorité `central` > `window`).
    if (centralMode === 'stopped') {
      effectiveSetpoint = frostTemp;
      heatSuppressed = true;
      setpointLowered = true;
    } else if (centralMode === 'frost') {
      effectiveSetpoint = frostTemp;
      setpointLowered = true;
    }
    // `heat_only` : consigne nominale, régulation nominale, seule l'étiquette change.
  } else if (windowResult.active) {
    switch (windowResult.action) {
      case 'frost':
        effectiveSetpoint = frostTemp;
        setpointLowered = true;
        break;
      case 'eco':
        // Température ÉCO du preset, pas sa variante « absence » : l'action fenêtre court-circuite
        // la résolution des presets (SPEC §6.3).
        effectiveSetpoint = config.presetTemps.eco;
        setpointLowered = true;
        break;
      default:
        // `turn_off` et `fan_only` : pas de chauffe. `fan_only` n'a pas de sens sans mode clim,
        // il est traité comme `turn_off` jusqu'à l'arrivée de `ac_mode` (SPEC §12).
        effectiveSetpoint = frostTemp;
        heatSuppressed = true;
        setpointLowered = true;
        break;
    }
  }

  // === 7bis. Mode sécurité =================================================
  //
  // Évalué avant la régulation : il décide quoi faire quand il n'y a précisément rien à réguler.

  // Une liaison orpheline — capteur ré-appairé, donc introuvable — rend `null` exactement comme
  // une absence de capteur. La déduire de la lecture faisait passer un capteur DISPARU pour un
  // capteur jamais configuré, et la sécurité ne s'armait pas dans le seul cas où on ne peut plus
  // rien attendre du capteur. C'est le device qui sait s'il en a désigné un.
  const safety = evaluateSafety({
    sensorStale: inputs.roomSensorBound && roomTemp === null,
    sensorBound: inputs.roomSensorBound,
    emitterMode: inputs.emitterMode,
    lastOnPercent: persistent.lastOnPercent,
    onoff: inputs.onoff,
    lastGoodReadingAtMs: persistent.lastGoodReadingAtMs,
    nowMs,
  }, config.safety);

  /*
   * Le mode sécurité PEUT-IL agir ? Il est évalué dans tous les cas — son compte à rebours et son
   * avertissement en dépendent — mais il ne doit rien commander quand la consigne vient d'être
   * abaissée délibérément. Remonter une pièce à 19 °C parce que son capteur s'est tu, alors que la
   * maison est en hors-gel de vacances ou que la fenêtre est ouverte, c'est faire tourner une
   * chaudière contre une décision explicite de l'utilisateur — jusqu'à vingt-quatre heures.
   */
  const safetyMayAct = safety.active && !setpointLowered;

  // === 8. Régulation =======================================================

  let onPercent = 0;
  let regulationState = persistent.regulation;
  let valveTarget: number | null = null;
  let regulatedSetpoint: number | null = null;
  /**
   * Puissance visée par un émetteur de type interrupteur, avant découpage temporel.
   * `null` = l'émetteur n'est pas un interrupteur, il n'y a rien à découper.
   */
  let switchDemand: number | null = null;

  if (heatSuppressed) {
    // Arrêt commandé : aucune mesure n'est nécessaire pour fermer une vanne. Ce cas passe donc
    // AVANT le capteur muet — un thermostat éteint doit s'éteindre même sans thermomètre.
    // Fermeture à 0 franc, et non `100 − maxClosingDegree` : le filet d'ouverture de ce réglage
    // vise la régulation sous le seuil, pas un thermostat qu'on vient d'éteindre.
    valveTarget = inputs.emitterMode === 'valve' ? 0 : null;
    // Même raisonnement sur un relais : un convecteur laissé allumé par un thermostat affiché
    // « éteint » est exactement l'écart que l'arrêt commandé doit supprimer.
    switchDemand = inputs.emitterMode === 'switch' ? 0 : null;
    regulatedSetpoint = toEmitterSetpoint(effectiveSetpoint);
  } else if (roomTemp === null) {
    // Capteur de pièce muet : SORTIE GELÉE, sauf sur un relais (voir plus bas). On ne calcule
    // rien, on n'accumule rien. Continuer le TPI sur une température figée, c'est l'emballement
    // thermique : l'écart resterait constant, la vanne s'ouvrirait un peu plus à chaque cycle et
    // personne ne le verrait avant d'entrer dans la pièce. `regulationState` reste tel quel : à la
    // reprise, l'intégrale repart de là où la mesure s'est tue, pas de zéro.
    //
    // Sauf si le mode sécurité s'applique : geler la sortie coupe la demande de chaleur, donc la
    // chaudière, et une pièce qui chauffait franchement se retrouve sans rien. On force alors un
    // repli minimal plutôt que de s'arrêter — exprimé dans l'unité de l'émetteur.
    if (safetyMayAct && inputs.emitterMode === 'valve') {
      onPercent = safety.onPercent;
      valveTarget = computeOpeningDegree(onPercent, {
        minOpeningDegree: config.minOpeningDegree,
        maxOpeningDegree: config.maxOpeningDegree,
        maxClosingDegree: config.maxClosingDegree,
        openingThreshold: config.openingThreshold,
      });
      regulatedSetpoint = toEmitterSetpoint(effectiveSetpoint);
    } else if (safetyMayAct) {
      // Mode consigne : une puissance n'a nulle part où aller, c'est une CONSIGNE de secours qu'on
      // impose. Sans elle, l'émetteur reste sur la dernière valeur écrite avant la panne — qui
      // peut être une consigne décalée vers le bas par l'auto-régulation, ou l'éco de la nuit.
      // Un réglage illisible retombe sur la consigne effective, jamais sur un NaN qui partirait
      // vers l'émetteur.
      regulatedSetpoint = toEmitterSetpoint(
        Number.isFinite(safety.setpoint) ? safety.setpoint : effectiveSetpoint,
      );
    } else if (inputs.emitterMode === 'switch') {
      // Le gel de sortie est le bon repli pour une VANNE : passive, sans eau chaude dedans elle ne
      // chauffe rien, et la demande passant à `unknown` la chaudière s'éteint d'elle-même. Un
      // relais, lui, a sa propre source d'énergie : le laisser dans son état, c'est un convecteur
      // allumé pour toujours sur une mesure morte. Le seul repli sûr est de COUPER.
      switchDemand = 0;
    }
  } else {
    // `on_percent` est calculé dans les DEUX modes : SPEC §2.3 définit `vtherm_power_percent`
    // comme la sortie TPI, indépendamment de la façon dont on parle à l'émetteur.
    onPercent = computeOnPercent({
      setpoint: effectiveSetpoint, roomTemp, outdoorTemp, slopePerHour,
    }, config.tpi).onPercent;

    if (inputs.emitterMode === 'valve') {
      // Interpolation affine de la plage utile de `on_percent` vers la course mécanique de la
      // vanne (SPEC §4.1) — arrondie au pas de 1 % accepté par la TRVZB.
      valveTarget = Math.round(computeOpeningDegree(onPercent, config));
      // En contrôle direct de vanne, la consigne envoyée reste la consigne BRUTE : elle ne sert
      // qu'à l'affichage de l'émetteur, c'est l'ouverture qui commande (SPEC §3, étape 4).
      regulatedSetpoint = toEmitterSetpoint(effectiveSetpoint);
    } else if (inputs.emitterMode === 'switch') {
      // Aucun offset d'auto-régulation ici : il corrige un régulateur qui régule, et un relais
      // n'en est pas un. C'est le même `on_percent` qu'en mode vanne, découpé en temps plus bas.
      switchDemand = onPercent;
      // Publiée pour l'affichage seulement : un interrupteur n'a pas de consigne à recevoir.
      regulatedSetpoint = toEmitterSetpoint(effectiveSetpoint);
    } else {
      const params = resolveRegulationParams(config.regulationMode, config.expertRegulation);
      /*
       * Intervalle depuis la dernière INTÉGRATION, en périodes de régulation.
       *
       * Deux choses ont changé ici. L'origine n'est plus le dernier pas du réducteur mais la
       * dernière fois que la boucle a intégré : l'ordonnanceur force un pas de tout le monde au
       * moindre événement, et prendre le pas pour référence faisait tourner la boucle jusqu'à deux
       * cents fois par heure. Et l'unité n'est plus le cycle TPI mais la période de régulation,
       * comme en amont — les deux ne coïncidaient que parce qu'ils valent 5 par défaut.
       *
       * Jamais négatif : une horloge qui recule ne charge pas l'intégrale.
       */
      const lastRegulationAtMs = regulationState.lastRegulationAtMs;
      const dtPeriods = lastRegulationAtMs === null
        ? 1
        : Math.max(0, nowMs - lastRegulationAtMs) / (config.autoRegulationPeriodMin * MS_PER_MINUTE);
      const regulation = computeOffset(
        {
          setpoint: effectiveSetpoint, roomTemp, outdoorTemp, dtPeriods, nowMs,
        },
        params,
        regulationState,
      );
      regulationState = regulation.nextState;
      regulatedSetpoint = toEmitterSetpoint(
        effectiveSetpoint + regulation.offset + deviceTempCompensation(config, inputs, roomTemp),
      );
    }
  }

  // === 8bis. Découpage temporel (mode interrupteur) ========================
  //
  // Le TPI a rendu une puissance ; ici elle devient du temps de marche. Le noyau n'arme aucune
  // minuterie : `stepDutyCycle` annonce l'instant de la prochaine bascule, qui rejoint les réveils
  // du pas (§14). Sans ce réveil, la coupure n'aurait lieu qu'au battement suivant et la puissance
  // réellement délivrée dépendrait de la période d'ordonnancement au lieu du calcul.
  //
  // `switchDemand === null` : rien à découper, l'émetteur n'est pas un interrupteur. Sur un
  // capteur muet la demande vaut 0 et le relais est coupé — un relais ne se gèle pas, voir §8.

  let dutyCycle = persistent.dutyCycle;
  let switchCommanded: boolean | null = null;
  let switchOn: (boolean | null)[] | null = null;
  let dutyWakeUpAtMs: number | null = null;

  if (inputs.emitterMode === 'switch' && switchDemand !== null) {
    const headCount = Math.max(1, Math.trunc(inputs.emitterCount ?? 1));
    const duty = stepDutyCycle(
      dutyCycle,
      switchDemand,
      {
        cycleMin: config.cycleMin,
        minActivationSec: config.minActivationSec,
        minDeactivationSec: config.minDeactivationSec,
      },
      nowMs,
      headCount,
    );
    dutyCycle = duty.nextState;
    // La pièce est chauffée dès qu'une tête l'est. Sur des têtes déphasées, c'est la seule lecture
    // juste : à 30 % sur trois relais décalés, il y en a presque toujours un qui consomme, et la
    // chaudière doit le savoir.
    switchCommanded = duty.commanded.some((on) => on);
    dutyWakeUpAtMs = duty.wakeUpAtMs;

    switchOn = duty.commanded.map((on, index) => {
      // Le relais a pu diverger sans nous : micro-coupure Zigbee (la prise revient sur son
      // `power_on_behavior`, souvent OFF), coupure de courant, bascule à la main. À puissance
      // saturée (`on_percent >= 1`) l'état commandé ne change JAMAIS, donc `duty.changed` est
      // éternellement faux et plus aucune écriture ne partirait : la pièce resterait froide toute
      // la journée pendant que l'app affiche « en chauffe ». Réaffirmer sur DIVERGENCE plutôt que
      // périodiquement ne coûte aucune commutation tant qu'il n'y en a pas — et un contacteur a une
      // durée de vie qui se compte en commutations.
      //
      // La divergence se lit TÊTE PAR TÊTE : l'agrégat vaut `true` dès qu'une seule chauffe, et le
      // comparer à l'état commandé d'une autre ferait voir une divergence permanente sur un groupe
      // déphasé — c'est-à-dire une réécriture de tous les relais à chaque pas.
      const reported = headState(inputs, index, emitterHeating, headCount);
      const diverged = reported !== null && reported !== on;

      // Une écriture inutile use le contacteur autant qu'une utile : on ne commande que sur bascule
      // réelle, sur divergence constatée, ou tant que rien n'est parti depuis le démarrage de l'app
      // — auquel cas le relais peut avoir été basculé à la main pendant l'arrêt.
      const never = (volatile.lastWrite.switchOn[index] ?? null) === null;
      return (duty.changed[index] === true || diverged || never) ? on : null;
    });
  }

  // === 9. Demande de chaleur ===============================================

  let demand: Demand;
  if (heatSuppressed) {
    // Décision définitive et non une ignorance : on vient de commander la fermeture.
    demand = { kind: 'inactive' };
  } else if (roomTemp === null) {
    if (safetyMayAct && inputs.emitterMode === 'valve') {
      // Le mode sécurité vient de commander une ouverture minimale : c'est une demande DÉLIBÉRÉE,
      // pas une ignorance. Sans ça l'agrégateur laisserait la chaudière éteinte et la vanne
      // s'ouvrirait sur un circuit froid — tout le travail du mode sécurité pour rien.
      demand = { kind: 'active', percent: valveTarget ?? 0 };
    } else if (safetyMayAct && emitterHeating !== null) {
      // Mode consigne : la sécurité a donné une consigne de secours, c'est l'émetteur qui dit s'il
      // chauffe. On ne l'invente pas plus ici que dans le cas nominal.
      demand = emitterHeating ? { kind: 'active', percent: 0 } : { kind: 'inactive' };
    } else if (inputs.emitterMode === 'switch') {
      // Le relais vient d'être coupé : ce n'est pas une ignorance, c'est une décision.
      demand = { kind: 'inactive' };
    } else {
      demand = { kind: 'unknown' };
    }
  } else if (inputs.emitterMode === 'valve') {
    // MÊME prédicat que `computeOpeningDegree` : sans ça, on finirait par compter une vanne
    // commandée ouverte comme inactive, ou l'inverse. `openingThreshold` est sur l'échelle de
    // `on_percent` (fraction 0..1), pas en points de pourcentage d'ouverture.
    const valveOpen = onPercent >= config.openingThreshold && onPercent > 0;
    demand = valveOpen
      ? { kind: 'active', percent: valveTarget ?? 0 }
      : { kind: 'inactive' };
  } else if (inputs.emitterMode === 'switch') {
    // Sur un relais, la demande de chaleur n'est rien d'autre que l'état commandé : pendant la
    // phase de marche l'émetteur consomme, pendant la phase d'arrêt il ne consomme rien. Aucune
    // lecture de l'émetteur n'est nécessaire — c'est nous qui décidons.
    demand = switchCommanded === true
      ? { kind: 'active', percent: roundTo(onPercent * 100, 1) }
      : { kind: 'inactive' };
  } else if (emitterHeating === null && inputs.emitterLacksHeatingState === true) {
    // Mode consigne, émetteur qui ne SAURA jamais dire s'il chauffe : notre propre calcul est la
    // seule information disponible, et elle porte sur une mesure fraîche. La chaudière peut alors
    // tourner pendant que la tête, jugeant sur son propre capteur, reste fermée — un circuit fermé
    // que la chaudière doit savoir encaisser, comme pour toute vanne thermostatique.
    demand = onPercent > 0
      ? { kind: 'active', percent: roundTo(onPercent * 100, 1) }
      : { kind: 'inactive' };
  } else if (emitterHeating === null) {
    // Mode consigne : la demande se lit sur l'émetteur (SPEC §9.2). Sans cette lecture on ne SAIT
    // pas, et `unknown` propage l'ignorance jusqu'à l'agrégateur, qui laisse la chaudière éteinte.
    demand = { kind: 'unknown' };
  } else {
    demand = emitterHeating
      ? { kind: 'active', percent: roundTo(onPercent * 100, 1) }
      : { kind: 'inactive' };
  }

  // === 9bis. Apprentissage de la préchauffe ================================
  //
  // Après la demande : un épisode a besoin de savoir si la pièce a réellement demandé de la
  // chaleur. Il n'apprend que d'une régulation nominale — toute décision qui coupe ou abaisse la
  // chauffe interrompt la montée qu'il observe.

  const episodeResult = stepEpisode(volatile.episode, persistent.preheatLearning, {
    roomTemp,
    roomAtMs: roomReading === null ? null : roomReading.atMs,
    outdoorTemp,
    setpoint: effectiveSetpoint,
    previousSetpoint: volatile.lastSetpoint,
    regulating: inputs.onoff && !heatSuppressed && !setpointLowered,
    demand,
    excluded: inputs.roomSensorIsEmitter === true,
  }, nowMs);

  // === 10. Écritures et déduplication ======================================
  //
  // La déduplication est une fonction de correction : le quota de l'API Athom se déclenche aussi en
  // production. Elle est déléguée à `writePolicy.shouldWrite` pour qu'il n'y ait qu'une seule
  // définition de « faut-il vraiment appeler l'appareil ».

  const lastWrite = volatile.lastWrite;
  const lastValve: LastWrite | null = lastWrite.valvePercent === null
    ? null
    : { value: lastWrite.valvePercent, atMs: lastWrite.atMs };
  const lastSetpoint: LastWrite | null = lastWrite.setpoint === null
    ? null
    : { value: lastWrite.setpoint, atMs: lastWrite.atMs };

  let valvePercent: number | null = null;
  if (valveTarget !== null) {
    // Une fermeture commandée n'est jamais retenue par le seuil de variation : c'est une décision
    // de sûreté, pas une optimisation. Avec `regulationThreshold` à 3 %, une vanne à 2 % resterait
    // sinon entrouverte sur un thermostat éteint.
    const opts: WriteOptions = heatSuppressed ? {} : { minDelta: config.regulationThreshold };
    if (shouldWrite(lastValve, valveTarget, opts, nowMs).write) {
      valvePercent = valveTarget;
    }
  }

  let setpointToEmitter: number | null = null;
  // Un émetteur de type interrupteur n'a, par définition de sa détection, aucune consigne
  // inscriptible : `regulatedSetpoint` n'y sert qu'à l'affichage, et l'écriture n'aurait nulle part
  // où aller.
  if (regulatedSetpoint !== null && inputs.emitterMode !== 'switch') {
    // En mode vanne la consigne n'est qu'un affichage : aucun seuil, on la réécrit quand elle
    // change. En mode consigne, c'est elle qui commande, et les deux garde-fous de la SPEC §5.2
    // (`auto_regulation_dtemp`, `auto_regulation_period_min`) s'appliquent.
    const opts: WriteOptions = (heatSuppressed || inputs.emitterMode === 'valve')
      ? {}
      : {
        minDelta: config.autoRegulationDtemp,
        minIntervalMs: config.autoRegulationPeriodMin * MS_PER_MINUTE,
      };
    if (shouldWrite(lastSetpoint, regulatedSetpoint, opts, nowMs).write) {
      setpointToEmitter = regulatedSetpoint;
    }
  }

  const wrote = valvePercent !== null || setpointToEmitter !== null;
  const nextLastWrite: VThermLastWrite = {
    valvePercent: valvePercent ?? lastWrite.valvePercent,
    setpoint: setpointToEmitter ?? lastWrite.setpoint,
    switchOn: mergeSwitchWrites(lastWrite.switchOn, switchOn),
    atMs: wrote ? nowMs : lastWrite.atMs,
  };

  // === 11. Étiquette d'état ================================================

  const stateContext: StateContext = {
    onoff: inputs.onoff,
    centralOverride,
    windowActive: windowResult.active,
    roomSensorMute,
    safetyActive: safetyMayAct,
    overpowered: false,
    away: presetResult.away,
    activity: presetResult.activity,
    heating: demand.kind === 'active',
  };
  const stateLabel: EffectiveState = resolveStateLabel(stateContext);

  // === 12. Mémento fenêtre =================================================
  //
  // Le noyau restaure naturellement la consigne à la fermeture, puisqu'il la recalcule à chaque
  // pas. Le mémento sert à ce que le noyau ne peut pas reconstruire : ce que l'utilisateur avait
  // choisi avant l'ouverture, que `runtime/` doit pouvoir rétablir sur les capabilities.

  const wasDetectedOpen = isDetectedOpen(persistent.window.phase);
  let windowMemento: WindowMemento | null = persistent.windowMemento;
  if (!wasDetectedOpen && windowDetected) {
    windowMemento = {
      onoff: inputs.onoff,
      preset: displayedPreset,
      setpoint: presetResult.setpoint,
    };
  } else if (wasDetectedOpen && !windowDetected) {
    windowMemento = null;
  }

  // === 13. Événements ======================================================
  //
  // Comparaison avec ce qui a été PUBLIÉ, jamais avec l'entrée courante : c'est ce qui garantit
  // qu'un événement part une seule fois sur un changement, et pas à chaque pas qui suit.
  // Un champ `null` signifie « jamais publié » et n'émet rien : au premier pas après un
  // redémarrage, aucun Flow fantôme.

  const published = volatile.lastPublished;
  const demandActive = demand.kind === 'active';
  const events: VThermEvent[] = [];

  if (published.windowOpen !== null && published.windowOpen !== windowDetected) {
    events.push(windowDetected ? { kind: 'window_opened' } : { kind: 'window_closed' });
  }
  if (published.preset !== null && published.preset !== displayedPreset) {
    events.push({ kind: 'preset_changed', preset: displayedPreset });
  }
  if (published.stateLabel !== null && published.stateLabel !== stateLabel) {
    events.push({ kind: 'state_changed', state: stateLabel });
  }
  // Un capteur qui se tait n'est signalé qu'appareil allumé : un thermostat éteint dont la pile
  // est vide n'a rien à annoncer, et un bandeau permanent est un bandeau qu'on apprend à ignorer.
  const sensorQuiet = roomSensorMute && inputs.onoff;
  if (published.sensorQuiet !== null && published.sensorQuiet !== sensorQuiet) {
    events.push(sensorQuiet ? { kind: 'sensor_quiet' } : { kind: 'sensor_recovered' });
  }
  // Seulement si la bascule change quelque chose : « la préchauffe démarre » sur une pièce déjà en
  // Confort tromperait un Flow de notification.
  if (applied !== null && (applied.preset !== persistent.preset || persistent.timedPreset !== null)) {
    events.push({
      kind: 'preheat_started',
      preset: applied.preset,
      atMs: applied.atMs,
      // L'avance RÉELLE, pas celle qu'on a calculée : une cible qui bascule au retour d'un arrêt
      // de l'app ne doit pas annoncer « 45 min d'avance » deux heures après son échéance.
      leadMin: Math.max(0, Math.round((applied.atMs - nowMs) / 60_000)),
    });
  }
  if (published.demandActive !== null && published.demandActive !== demandActive) {
    // `unknown` compte comme une demande arrêtée : c'est déjà ce que l'agrégateur en fait, et deux
    // lectures divergentes du même état finiraient par allumer une chaudière sur de l'inconnu.
    events.push(demand.kind === 'active'
      ? { kind: 'demand_started', percent: demand.percent }
      : { kind: 'demand_stopped' });
  }

  // === 14. Prochain réveil =================================================
  //
  // Remplace TOUTES les minuteries de l'app : le noyau n'en arme aucune, il annonce l'instant où sa
  // décision changera sans nouvelle entrée. `null` = rien en attente, l'ordonnanceur peut dormir
  // jusqu'à son propre cycle.

  const wakeUps: number[] = [];
  const nextWindow = windowResult.nextState;
  if (config.window.mode !== 'off') {
    if (nextWindow.phaseSinceMs !== null) {
      // Les deux délais sont distincts chez VT : `window_delay` confirme l'ouverture,
      // `window_off_delay` la fermeture. Réveiller sur le mauvais des deux ferait restaurer la
      // chauffe trop tôt ou trop tard, silencieusement.
      if (nextWindow.phase === 'pending_open') {
        wakeUps.push(nextWindow.phaseSinceMs + config.window.delaySec * 1000);
      } else if (nextWindow.phase === 'pending_close') {
        wakeUps.push(nextWindow.phaseSinceMs + config.window.offDelaySec * 1000);
      }
    }
    // Durée maximale de détection auto : seule la phase `open` y est soumise (windowDetector.mts).
    if (config.window.mode === 'auto' && nextWindow.phase === 'open' && nextWindow.openSinceMs !== null) {
      wakeUps.push(nextWindow.openSinceMs + config.window.autoMaxDurationSec * 1000);
    }
  }
  if (config.motion.enabled && motionState.pendingSinceMs !== null) {
    const delaySec = motionState.raw ? config.motion.delaySec : config.motion.offDelaySec;
    wakeUps.push(motionState.pendingSinceMs + delaySec * 1000);
  }
  if (timedPreset !== null) {
    wakeUps.push(timedPreset.untilMs);
  }
  // Instant de démarrage calculé de la prochaine cible. L'avance grandit la nuit à mesure que la
  // pièce refroidit : ce réveil sert la précision, le cycle de `cycleMin` borne le retard.
  if (preheat.wakeUpAtMs !== null) {
    wakeUps.push(preheat.wakeUpAtMs);
  }
  // Prochaine bascule du relais. C'est ce qui fait que la coupure se produit à l'heure dite et non
  // au battement suivant : sans elle, un cycle de 5 min à 10 % de puissance resterait allumé
  // jusqu'au prochain recalcul, soit cinq fois trop longtemps.
  if (dutyWakeUpAtMs !== null) {
    wakeUps.push(dutyWakeUpAtMs);
  }
  const wakeUpAtMs = wakeUps.length === 0 ? null : Math.min(...wakeUps);

  // === 15. Capabilities à publier ==========================================
  //
  // Une clé absente = valeur non calculable à ce pas, donc capability inchangée. C'est le mécanisme
  // du gel de sortie : publier un 0 de remplacement afficherait un mensonge à l'utilisateur et,
  // pour `vtherm_power_percent`, fausserait durablement les graphiques Insights.

  const capabilities: Record<string, number | boolean | string> = {
    vtherm_preset: displayedPreset,
    vtherm_state: stateLabel,
    // La consigne CHOISIE, pas celle qui part vers l'émetteur : `target_temperature` est setable et
    // y republier une valeur calculée ferait lutter l'app contre l'utilisateur. Ce qui part
    // réellement est exposé en lecture seule sous `vtherm_regulated_setpoint` (SPEC §2.3).
    target_temperature: toEmitterSetpoint(presetResult.setpoint),
  };
  if (roomTemp !== null) {
    capabilities.measure_temperature = roomTemp;
  }
  // Deux cas de plus où il y a bel et bien quelque chose à montrer, capteur muet ou non : le mode
  // sécurité, qui CALCULE une ouverture ou une consigne et les envoie réellement au matériel, et
  // le relais coupé faute de mesure — une commande, pas un gel. Les taire affichait la dernière
  // valeur vivante : 74 % à l'écran pour 10 % commandés, un facteur 7,4 gravé dans les Insights,
  // et un utilisateur qui ne peut pas voir ce que l'app fait.
  if (!roomSensorMute || setpointLowered || safety.active || switchDemand !== null) {
    capabilities.vtherm_power_percent = roundTo(onPercent * 100, 1);
    if (valveTarget !== null) {
      capabilities.vtherm_valve_open = valveTarget;
    }
    if (regulatedSetpoint !== null) {
      capabilities.vtherm_regulated_setpoint = regulatedSetpoint;
    }
  }
  if (slopePerHour !== null) {
    capabilities.vtherm_slope = slopePerHour;
  }
  if (inputs.windowContact !== null) {
    capabilities.alarm_contact = windowDetected;
  }
  if (config.motion.enabled) {
    capabilities.alarm_motion = motionState.confirmed;
  }
  // Toujours publiée, capteur ou non : un forçage par Flow marche sans capteur de présence, et
  // c'était la seule chose qu'il changeait sans le montrer nulle part. `null` (ni capteur ni
  // forçage) vaut présent, comme pour la consigne. Publiée aussi en Manuel, qui ignore l'absence :
  // c'est l'état de présence qu'on montre, pas son effet — un « absent » forcé doit se voir.
  capabilities.vtherm_presence = presence !== false;

  // === 16. Avertissement ===================================================
  //
  // Seul le capteur de pièce muet justifie un avertissement : c'est le seul repli qui SUSPEND la
  // régulation. Les autres dégradent sans bloquer, et un avertissement permanent sur un émetteur
  // qui n'expose pas son état de chauffe serait un bandeau que l'utilisateur apprendrait à ignorer.
  // Rien à signaler sur un appareil éteint.

  // Une CLÉ, jamais une phrase : `lib/` ne connaît aucune langue, `runtime/` traduit.
  //
  // Trois cas et non deux. L'ancien texte annonçait « aucune commande envoyée » y compris quand le
  // mode sécurité venait d'en envoyer une — l'avertissement disait alors exactement le contraire
  // de ce que faisait l'app, ce qui est pire que pas d'avertissement du tout.
  // `roomSensorBound` et non la lecture : une liaison orpheline est un capteur muet, pas un
  // thermostat sans thermomètre, et les deux ne se corrigent pas de la même façon.
  let warning: VThermWarning | null = null;
  if (sensorQuiet) {
    if (!inputs.roomSensorBound) warning = 'no_sensor';
    else warning = safetyMayAct ? 'sensor_stale_safety' : 'sensor_stale';
  }

  // === 17. État suivant ====================================================

  const nextState: VThermState = {
    persistent: {
      version: 1,
      preset,
      manualSetpoint: persistent.manualSetpoint,
      timedPreset,
      window: nextWindow,
      windowMemento,
      regulation: regulationState,
      dutyCycle,
      lastRunAtMs: nowMs,
      /*
       * Mémorisée seulement quand la mesure est vivante ET que la régulation a réellement eu lieu.
       *
       * La garde d'origine n'écartait que la valeur de secours du mode sécurité. Elle laissait
       * passer le ZÉRO d'un pas supprimé : fenêtre ouverte, hors-gel de vacances, thermostat
       * éteint une seconde par un Flow — la puissance n'y est jamais calculée, ou elle est calculée
       * contre une consigne de 7 °C. Une fenêtre ouverte dix minutes effaçait donc la mémoire, et
       * le mode sécurité restait désarmé pour toutes les pannes de capteur suivantes : la pièce qui
       * chauffait à 74 % quatre minutes plus tôt se retrouvait sans rien, en janvier.
       */
      lastOnPercent: roomTemp === null || setpointLowered ? persistent.lastOnPercent : onPercent,
      // Origine du compte à rebours du mode sécurité : l'instant de la dernière mesure VIVANTE.
      // Comme `lastOnPercent`, elle ne bouge pas tant que le capteur se tait — sans quoi la borne
      // de durée maximale ne serait jamais atteinte.
      lastGoodReadingAtMs: roomTemp === null ? persistent.lastGoodReadingAtMs : nowMs,
      preheatTargets: preheat.remaining,
      preheatLearning: episodeResult.learning,
    },
    volatile: {
      slope: slopeState,
      motion: motionState,
      lastWrite: nextLastWrite,
      lastPublished: {
        stateLabel,
        preset: displayedPreset,
        windowOpen: windowDetected,
        demandActive,
        sensorQuiet,
      },
      episode: episodeResult.episode,
      lastSetpoint: effectiveSetpoint,
    },
  };

  const outputs: VThermOutputs = {
    stateLabel,
    setpointToEmitter,
    valvePercent,
    switchOn,
    onPercent,
    slopePerHour,
    regulatedSetpoint,
    demand,
    capabilities,
    events,
    wakeUpAtMs,
    warning,
  };

  return { outputs, nextState };
}
