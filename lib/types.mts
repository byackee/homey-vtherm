import type { SafetyParams } from './safety.mjs';
import type { DutyCycleState } from './dutyCycle.mjs';
/**
 * Contrat du cœur algorithmique.
 *
 * Règle absolue de ce fichier et de tous les modules qui l'importent : AUCUNE référence à Homey.
 * Les fonctions du cœur sont pures — elles reçoivent un état, retournent le suivant, et ne lisent
 * jamais l'horloge elles-mêmes (`nowMs` est toujours un paramètre). C'est ce qui les rend testables
 * sans Homey et sans attendre.
 */

/**
 * `activity` représente le preset Activité (SPEC §7) : il n'a pas de température propre, sa
 * consigne dépend du mouvement (voir presetResolver.mts). Ajout additif au contrat pour ce point
 * précis — autorisé explicitement, le reste de ce fichier reste inchangé.
 */
export type Preset = 'frost' | 'eco' | 'comfort' | 'boost' | 'none' | 'activity';

/** État effectif affiché, distinct du preset choisi (voir SPEC §2.3). */
export type EffectiveState =
  | 'off' | 'idle' | 'heating' | 'window' | 'away' | 'activity'
  | 'central' | 'safety' | 'power';

export type CentralMode = 'auto' | 'stopped' | 'heat_only' | 'frost';

export type WindowMode = 'off' | 'sensor' | 'auto';
export type WindowAction = 'turn_off' | 'frost' | 'eco' | 'fan_only';

export type RegulationMode = 'none' | 'slow' | 'light' | 'medium' | 'strong' | 'expert';

/**
 * Comment on parle à l'émetteur : ouverture de vanne pilotée, consigne décalée, ou interrupteur.
 *
 * `switch` est le `over_switch` de VT : un émetteur qui ne sait qu'être allumé ou éteint. La même
 * puissance calculée par le TPI y devient du TEMPS de marche (voir lib/dutyCycle.mts) au lieu
 * d'une ouverture — c'est ce qui rend proportionnel un radiateur qui ne l'est pas.
 */
export type EmitterMode = 'valve' | 'setpoint' | 'switch';

/** Synchronisation du capteur de pièce vers l'émetteur (SPEC §5.3). */
export type SyncMode = 'off' | 'external' | 'calibration';

// ---------------------------------------------------------------------------
// TPI (SPEC §4)
// ---------------------------------------------------------------------------

export interface TpiParams {
  coefInt: number;
  coefExt: number;
  /**
   * Dépassement toléré **quand la température monte**. 0 = seuils désactivés.
   * Ce n'est PAS un seuil d'hystérésis : voir `computeOnPercent` et SPEC §4.
   */
  thresholdHigh: number;
  /** Dépassement toléré **quand la température descend**. 0 = seuils désactivés. */
  thresholdLow: number;
}

export interface TpiInput {
  setpoint: number;
  roomTemp: number;
  /** `null` quand aucun capteur extérieur n'est configuré : le terme externe vaut alors 0. */
  outdoorTemp: number | null;
  /**
   * Pente de température en °C/h, `null` tant qu'elle n'est pas calculable.
   * Entrée **obligatoire** : chez VT (`prop_algo_tpi.py`) les seuils haut/bas dépendent du SIGNE
   * de la pente. Sans elle, les seuils n'ont aucun effet — ce n'est pas un raffinement optionnel.
   */
  slopePerHour: number | null;
}

/**
 * Le TPI est **sans état** : VT ne conserve aucun verrou entre deux pas. Une première rédaction
 * avait inventé un `TpiState { cutOff }` d'hystérésis qui n'existe nulle part dans VT.
 */
export interface TpiResult {
  onPercent: number;
}

/**
 * Passage de `on_percent` à l'ouverture de vanne (SPEC §4.1, `opening_degree_algorithm.py`).
 *
 * Attention aux unités, elles diffèrent d'un champ à l'autre — c'est ainsi chez VT :
 * `openingThreshold` est sur l'échelle de `on_percent` (fraction 0..1), les trois degrés sont
 * des pourcentages 0..100. C'est ce qui fait que `on_percent = 1` rend exactement
 * `maxOpeningDegree`.
 */
export interface OpeningDegreeParams {
  /** Fraction 0..1, même échelle que `onPercent`. En dessous, la vanne est fermée. */
  openingThreshold: number;
  /** En %, 0..100. Ouverture minimale quand la chauffe démarre. */
  minOpeningDegree: number;
  /** En %, 0..100. */
  maxOpeningDegree: number;
  /** En %, 0..100. Sous le seuil, l'ouverture vaut `100 − maxClosingDegree`, et non zéro. */
  maxClosingDegree: number;
}

// ---------------------------------------------------------------------------
// Auto-régulation par offset de consigne (SPEC §5.2)
// ---------------------------------------------------------------------------

export interface RegulationParams {
  kp: number;
  ki: number;
  kExt: number;
  offsetMax: number;
  accumulatedErrorThreshold: number;
  overheatProtection: boolean;
}

export interface RegulationInput {
  setpoint: number;
  roomTemp: number;
  /** `null` ⇒ VT saute **entièrement** l'auto-régulation (voir `computeOffset`). */
  outdoorTemp: number | null;
  /**
   * Intervalle depuis la dernière INTÉGRATION, exprimé en périodes de régulation
   * (`auto_regulation_period_min`, 1 = une période complète).
   *
   * Deux corrections tiennent dans cette phrase. L'unité d'abord : l'amont divise par sa période
   * de régulation, pas par le cycle TPI — les deux ne coïncident que parce qu'ils valent 5 par
   * défaut, et `cycle_min` est réglable de 1 à 60. L'origine ensuite : c'est la dernière fois que
   * la boucle a réellement intégré, pas le dernier pas du réducteur.
   *
   * Sous 1, la boucle N'INTÈGRE PAS — voir `computeOffset`.
   */
  dtPeriods: number;
  /** Horodatage du pas, pour marquer l'intégration. `lib/` ne lit jamais l'horloge lui-même. */
  nowMs: number;
}

export interface RegulationState {
  accumulatedError: number;
  /**
   * Instant de la dernière intégration effective de la boucle PI.
   *
   * La boucle n'avance QU'UNE fois par `auto_regulation_period_min`, comme en amont. Sans cette
   * date, `dt` mesurait l'écart entre deux pas du réducteur — or l'ordonnanceur force un pas de
   * TOUS les participants au moindre événement, donc `dt` tombait sous 0,5 dans 98 à 100 % des cas
   * dès trois thermostats. Le plancher de la protection surchauffe y ramenait le diviseur à 1, et
   * la protection ne protégeait plus rien.
   *
   * `null` tant que la boucle n'a jamais tourné : le premier pas intègre alors avec `dt = 1`.
   */
  lastRegulationAtMs: number | null;
}

export interface RegulationResult {
  offset: number;
  nextState: RegulationState;
}

// ---------------------------------------------------------------------------
// Pente de température (SPEC §6.2)
// ---------------------------------------------------------------------------

/**
 * Lissage de la pente chez VT (`open_window_algorithm.py`) : `pente = 0,2 × précédente + 0,8 × instantanée`,
 * arrondi à 2 décimales. Ce n'est **pas** une EMA à demi-vie — les `max_alpha`/`halflife` qu'une
 * première rédaction avait repris pilotent chez VT une *température* lissée, pas une pente.
 */
export interface SlopeParams {
  /** Poids de la pente instantanée dans le lissage. VT : 0,8. */
  alpha: number;
  /** Décimales conservées. VT : 2. */
  precision: number;
  /** Nombre minimal de mesures avant de publier une pente. VT : 4. */
  minSamples: number;
  /** Au-delà, en valeur absolue et en °C/h, la mesure est jugée aberrante et ignorée. VT : 120. */
  maxAbsSlopePerHour: number;
  /** Silence au-delà duquel un point fictif est injecté, en secondes. VT : 1800 (30 min). */
  staleAfterSec: number;
}

export interface SlopeState {
  /** Pente lissée courante, déjà arrondie. `null` tant qu'aucune pente n'a pu être calculée. */
  slope: number | null;
  lastMs: number | null;
  /** Dernière température vue, nécessaire pour calculer la pente instantanée du pas suivant. */
  lastTemp: number | null;
  /** Mesures retenues, plafonné à `minSamples` : au-delà, l'information n'a plus d'usage. */
  sampleCount: number;
}

export interface SlopeResult {
  /** °C par heure. `null` tant que la garde des `minSamples` points n'est pas franchie. */
  slopePerHour: number | null;
  nextState: SlopeState;
}

// ---------------------------------------------------------------------------
// Détection d'ouverture (SPEC §6)
// ---------------------------------------------------------------------------

export interface WindowParams {
  mode: WindowMode;
  /** Délai de confirmation d'**ouverture** (`window_delay` chez VT). */
  delaySec: number;
  /**
   * Délai de confirmation de **fermeture** (`window_off_delay` chez VT).
   * Réglage distinct : VT n'a jamais eu de délai symétrique, contrairement à ce qu'une première
   * rédaction supposait. On peut vouloir couper vite et restaurer lentement, ou l'inverse.
   */
  offDelaySec: number;
  action: WindowAction;
  autoOpenThreshold: number;
  autoCloseThreshold: number;
  autoMaxDurationSec: number;
}

export interface WindowInput {
  /** État du capteur, `null` si aucun capteur n'est lié. */
  sensorOpen: boolean | null;
  slopePerHour: number | null;
  /** Action Flow « ignorer la fenêtre » : la détection est neutralisée. */
  bypass: boolean;
}

export type WindowPhase = 'closed' | 'pending_open' | 'open' | 'pending_close';

export interface WindowState {
  phase: WindowPhase;
  /** Début de la phase courante, pour les délais de confirmation. */
  phaseSinceMs: number | null;
  /** Début de la détection effective, pour la durée maximale du mode auto. */
  openSinceMs: number | null;
  /**
   * Mode auto : la détection est DÉSARMÉE jusqu'à ce que la pente se rétablisse.
   *
   * Posé par la fermeture forcée sur durée maximale, levé au premier signal de fermeture. Sans
   * lui, la fermeture forcée se rouvrait elle-même : couper le chauffage trente minutes garantit
   * que la pièce descend encore, donc que le signal d'ouverture est toujours vrai à la levée. La
   * pièce n'était rendue au chauffage que le temps du délai de confirmation, indéfiniment.
   */
  autoDisarmed: boolean;
}

export interface WindowResult {
  /** Vrai quand la détection est confirmée et doit primer sur le preset. */
  active: boolean;
  action: WindowAction | null;
  nextState: WindowState;
}

// ---------------------------------------------------------------------------
// Presets, présence, mouvement (SPEC §7-8)
// ---------------------------------------------------------------------------

export interface PresetTemps {
  frost: number;
  eco: number;
  comfort: number;
  boost: number;
}

/** Températures appliquées en cas d'absence. Le hors-gel n'en a pas : il est déjà minimal. */
export interface AwayTemps {
  eco: number;
  comfort: number;
  boost: number;
}

export interface MotionConfig {
  /** Faux si l'un des quatre réglages manque : le preset Activité n'est alors pas proposé. */
  enabled: boolean;
  motionPreset: Exclude<Preset, 'none'>;
  noMotionPreset: Exclude<Preset, 'none'>;
  delaySec: number;
  offDelaySec: number;
}

export interface MotionState {
  /** Dernier état brut du capteur. */
  raw: boolean;
  /** État confirmé après temporisation. */
  confirmed: boolean;
  pendingSinceMs: number | null;
}

export interface TimedPreset {
  preset: Preset;
  untilMs: number;
  /** Preset à restaurer à l'échéance. */
  previous: Preset;
}

export interface PresetInput {
  preset: Preset;
  /** Consigne libre, utilisée quand le preset vaut `none`. */
  manualSetpoint: number;
  presetTemps: PresetTemps;
  awayTemps: AwayTemps;
  /** `null` quand aucun capteur de présence n'est configuré. */
  presence: boolean | null;
  motion: MotionConfig;
  motionState: MotionState;
  timedPreset: TimedPreset | null;
}

export interface PresetResult {
  setpoint: number;
  /** Preset réellement utilisé pour le calcul, après preset temporisé et Activité. */
  effectivePreset: Preset;
  away: boolean;
  activity: boolean;
  /** Vrai si le preset temporisé vient d'expirer : l'appelant doit le purger et restaurer. */
  timedExpired: boolean;
}

// ---------------------------------------------------------------------------
// Préchauffe anticipée (SPEC §14)
// ---------------------------------------------------------------------------

/**
 * Les presets qu'une cible peut viser. `activity` dépend du mouvement et `none` de la consigne
 * manuelle : aucun des deux n'a de température connue à l'avance, donc rien à anticiper.
 */
export type PreheatPreset = 'frost' | 'eco' | 'comfort' | 'boost';

/** « Ce preset, à cet instant ». `atMs` est absolu, figé au lancement de la carte. */
export interface PreheatTarget {
  preset: PreheatPreset;
  atMs: number;
}

/** Pourquoi un épisode a été écarté. Une clé, jamais une phrase : `lib/` ne connaît aucune langue. */
export type EpisodeRejectReason =
  /** Arrêt, mode central, fenêtre : quelqu'un a coupé ou abaissé la chauffe en route. */
  | 'interrupted'
  /** Le capteur de pièce s'est tu. */
  | 'sensor'
  /** La pièce n'a pas réellement demandé de chaleur : une montée sans chauffe ne dit rien. */
  | 'demand'
  | 'too_long'
  | 'too_small'
  /** Vitesse hors de toute plausibilité physique. */
  | 'rate'
  /** Frémissement et arrivée sur la même lecture : sonde trop grossière pour chronométrer. */
  | 'coarse';

/** Un épisode accepté, gardé pour le modèle extérieur du lot suivant. */
export interface PreheatEpisodeRecord {
  atMs: number;
  ratePerHour: number;
  deadTimeMin: number;
  /** Température extérieure moyenne pendant la montée, `null` sans capteur. */
  outdoorMean: number | null;
}

/** Ce que l'app a appris de la pièce. Durable : c'est des jours de mesures. */
export interface PreheatLearning {
  deadTimeMin: number;
  ratePerHour: number;
  accepted: number;
  rejected: number;
  lastRejectReason: EpisodeRejectReason | null;
  /**
   * Température où la dernière montée acceptée a plafonné, `null` si elle a atteint sa consigne.
   * Une tête en mode consigne se ferme souvent avant : la préchauffe ne pourra pas faire mieux,
   * et le dire évite de croire à une panne.
   */
  plateauTemp: number | null;
  history: readonly PreheatEpisodeRecord[];
}

/** Une remontée en cours d'observation. Volatile : perdue au redémarrage, sans gravité. */
export interface PreheatEpisode {
  startMs: number;
  startTemp: number;
  setpoint: number;
  /** Premier frémissement : instant et température de la première hausse visible. */
  riseAtMs: number | null;
  riseTemp: number | null;
  /** Maximum atteint et instant de sa PREMIÈRE atteinte. */
  maxTemp: number;
  maxAtMs: number;
  /** Une demande `active` a été vue depuis le début. */
  demandSeen: boolean;
  outdoorSum: number;
  /** Pas avec une lecture extérieure fraîche, sur `steps` pas observés. */
  outdoorCount: number;
  steps: number;
}

// ---------------------------------------------------------------------------
// Chaudière centrale (SPEC §9.2)
// ---------------------------------------------------------------------------

export interface BoilerParams {
  /** Nombre d'émetteurs en demande à partir duquel on allume. */
  threshold: number;
  activationDelaySec: number;
  /**
   * Délai minimal avant tout nouvel **ALLUMAGE**. Jamais nul — garde-fou anti-pulsation.
   * Ne s'applique JAMAIS à l'extinction : voir `stepBoiler` et SPEC §9.2.
   */
  minDwellSec: number;
  /** 0 = désactivé. */
  keepAliveSec: number;
}

export interface BoilerState {
  commanded: boolean;
  lastChangeMs: number | null;
  /** Début de l'attente du délai d'activation. */
  pendingSinceMs: number | null;
  lastKeepAliveMs: number | null;
  /**
   * Faux tant que l'état commandé n'a pas été réellement écrit sur le relais depuis le démarrage.
   *
   * Sans ce drapeau, un état restauré depuis le `store` est considéré comme déjà appliqué, et
   * `stepBoiler` ne renvoie aucune commande : si quelqu'un a basculé le relais à la main pendant
   * que l'app était arrêtée, l'écart n'est jamais rattrapé. Remettre ce champ à `false` à la
   * relecture force une réaffirmation au premier pas.
   */
  affirmed: boolean;
  /**
   * Dernière correction d'un relais trouvé divergent. `null` quand il n'y en a jamais eu, et
   * remis à `null` par toute vraie commutation : le compteur borne les RETENTATIVES, il ne doit
   * pas retenir la main d'une correction qui suit un ordre tout neuf.
   */
  lastDivergenceFixMs: number | null;
  /**
   * Dernière coupure d'un relais trouvé allumé sans demande. `null` quand il n'y en a jamais eu.
   *
   * Séparé de `lastChangeMs`, et il le faut. Une correction ne change pas l'état commandé, donc
   * elle ne doit pas toucher `lastChangeMs` — c'est ce qui la distingue d'une commutation partout
   * ailleurs. Mais celle-ci arrête un brûleur qui TOURNAIT : côté chaudière c'est bel et bien une
   * extinction, et le prochain allumage doit attendre le garde-fou comme après n'importe quelle
   * autre. Sans ce champ, une correction à t puis une demande à t+1 s rallumaient une seconde
   * après avoir coupé — le court-cycle même que le garde-fou existe pour empêcher.
   */
  lastForcedOffMs: number | null;
}

export interface BoilerResult {
  /** `true`/`false` = commuter, `null` = ne rien écrire à ce tick. */
  command: boolean | null;
  /** Vrai quand l'écriture est un simple rappel périodique, pas un changement d'état. */
  keepAlive: boolean;
  /**
   * Vrai quand l'écriture ne fait que remettre le relais en accord avec l'état déjà commandé,
   * au démarrage de l'app. L'appelant doit l'écrire, mais ne doit PAS déclencher de carte Flow.
   */
  affirmation: boolean;
  /**
   * Vrai quand l'écriture corrige un relais qu'on a trouvé dans un autre état que celui commandé.
   *
   * Comme la réaffirmation de démarrage : l'appelant doit FORCER l'écriture — la valeur est
   * identique à la dernière envoyée, donc la déduplication la supprimerait — et ne doit déclencher
   * aucune carte Flow, puisque du point de vue de l'app rien n'a changé d'état.
   */
  divergence: boolean;
  /**
   * Vrai quand la demande est satisfaite, le délai d'activation écoulé, et que seul le garde-fou
   * anti-pulsation empêche l'allumage.
   *
   * Sans ce signal, l'attente est parfaitement muette : l'utilisateur qui change sa consigne deux
   * fois en une minute voit une chaudière qui « ne change pas de statut », et rien nulle part ne
   * dit pourquoi. C'est un état d'attente normal, pas une erreur — mais il doit être traçable.
   */
  ignitionBlocked: boolean;
  nextState: BoilerState;
}

// ---------------------------------------------------------------------------
// Lecture de capteur horodatée (PLAN, principe directeur n°3)
// ---------------------------------------------------------------------------

/**
 * Une mesure n'est jamais un nombre nu. C'est le TYPE qui force à traiter le capteur muet,
 * au lieu de le découvrir un jour de gel : impossible de lire `.value` sans avoir vu `.stale`.
 */
export interface Reading<T> {
  value: T;
  atMs: number;
  stale: boolean;
}

// ---------------------------------------------------------------------------
// État agrégé d'un VTherm (SPEC §11)
// ---------------------------------------------------------------------------

/** État mémorisé juste avant l'application d'une action fenêtre, pour la restauration. */
export interface WindowMemento {
  onoff: boolean;
  preset: Preset;
  setpoint: number;
}

/**
 * Ce qui doit survivre à un redémarrage de l'app (`store` du device).
 *
 * `version` n'est pas décoratif : sans lui, un champ absent après mise à jour devient `undefined`,
 * puis `NaN` au premier calcul, puis une capability morte pour toute la durée de vie de l'app.
 */
export interface VThermPersistentState {
  /**
   * Dernière puissance calculée sur une mesure vivante.
   *
   * Le mode sécurité en a besoin pour juger si l'arrêt est dangereux : une pièce qui ne chauffait
   * presque pas ne risque pas de geler. Persistée, sinon un redémarrage pendant une panne de
   * capteur ferait perdre le seul élément qui permet de décider.
   */
  lastOnPercent: number;
  /**
   * Instant de la dernière mesure de pièce exploitable, ou `null` si on n'en a jamais vu.
   *
   * Persisté pour la même raison que `lastOnPercent` : c'est l'origine du compte à rebours du
   * mode sécurité (`SafetyParams.maxDurationMs`). Volatile, il repartirait de zéro à chaque
   * redémarrage de l'app — et la borne de 24 h ne serait jamais atteinte sur un capteur mort
   * depuis des semaines, ce qui est précisément le cas qu'elle existe pour fermer.
   */
  lastGoodReadingAtMs: number | null;

  readonly version: 1;
  preset: Preset;
  manualSetpoint: number;
  timedPreset: TimedPreset | null;
  window: WindowState;
  windowMemento: WindowMemento | null;
  regulation: RegulationState;
  /**
   * Découpage temporel du mode `switch` : début du cycle courant et dernier état commandé.
   *
   * Persisté, et ce n'est pas un confort. Sans lui, un redémarrage de l'app repart sur un cycle
   * neuf au milieu du précédent : un radiateur qui venait de faire ses trois minutes de marche en
   * refait trois d'affilée, et la pièce reçoit le double de la puissance demandée. Le `commanded`
   * évite en plus de réaffirmer un état que le relais porte déjà.
   */
  dutyCycle: DutyCycleState;
  /** Instant du dernier pas exécuté. Sert à la règle SPEC §11 « arrêt > 1 h ⇒ RAZ de l'intégrale ». */
  lastRunAtMs: number;
  /** Cibles de préchauffe pendantes, triées par échéance (SPEC §14). */
  preheatTargets: readonly PreheatTarget[];
  preheatLearning: PreheatLearning;
}

/**
 * Dernières valeurs réellement parties vers l'émetteur.
 * Nommé `VThermLastWrite` pour ne pas entrer en collision avec le `LastWrite` par capability
 * de `writePolicy.mts`, qui porte une valeur unique et non un couple.
 */
export interface VThermLastWrite {
  valvePercent: number | null;
  setpoint: number | null;
  /**
   * Dernier état réellement envoyé à chaque émetteur de type interrupteur, dans l'ordre des têtes.
   *
   * Une entrée `null` — ou absente, sur une tête qu'on vient d'ajouter — signifie « rien n'est
   * parti depuis le démarrage de l'app » : le prochain pas doit alors commander, même si le cycle
   * relu du `store` dit que le relais est déjà dans le bon état. Personne ne garantit qu'il n'a pas
   * été basculé à la main pendant que l'app était arrêtée.
   */
  switchOn: readonly (boolean | null)[];
  atMs: number;
}

/**
 * Dernières valeurs publiées, base de comparaison des déclencheurs Flow.
 * `null` = jamais publié : au tout premier pas après un démarrage, aucun événement ne part.
 * Sans ce `null`, chaque redémarrage d'app tirerait une rafale de Flows fantômes.
 */
export interface PublishedSnapshot {
  stateLabel: EffectiveState | null;
  preset: Preset | null;
  windowOpen: boolean | null;
  demandActive: boolean | null;
  sensorQuiet: boolean | null;
}

/** Ce qui se reconstruit en quelques cycles et n'a donc rien à faire dans le `store`. */
export interface VThermVolatileState {
  slope: SlopeState;
  motion: MotionState;
  lastWrite: VThermLastWrite;
  lastPublished: PublishedSnapshot;
  /** Remontée en cours d'observation pour l'apprentissage de la préchauffe. */
  episode: PreheatEpisode | null;
  /** Consigne effective du pas précédent : un épisode ne s'ouvre que sur son changement. */
  lastSetpoint: number | null;
}

export interface VThermState {
  persistent: VThermPersistentState;
  volatile: VThermVolatileState;
}

/** Ce que la migration ne peut pas deviner et qui vient des réglages du device. */
export interface VThermStateDefaults {
  preset: Preset;
  manualSetpoint: number;
}

// ---------------------------------------------------------------------------
// Étiquette d'état effectif (SPEC §2.3)
// ---------------------------------------------------------------------------

/**
 * Entrées de la table de priorité de `vtherm_state`.
 * `roomSensorMute` et `overpowered` n'ont pas d'usage en v1 : ils sont déjà là pour que l'ajout
 * de `safety` et `power` en v1.1 soit l'édition d'UNE ligne de la table (SPEC §12).
 */
export interface StateContext {
  /** Le mode sécurité a pris le relais d'un capteur muet (voir lib/safety.mts). */
  safetyActive: boolean;

  onoff: boolean;
  /** Mode central non-`auto` ET respecté par ce device (`use_central_mode`). */
  centralOverride: boolean;
  windowActive: boolean;
  roomSensorMute: boolean;
  overpowered: boolean;
  away: boolean;
  activity: boolean;
  /** Demande de chaleur en cours. */
  heating: boolean;
}

// ---------------------------------------------------------------------------
// Réducteur racine (PLAN, lot 1bis)
// ---------------------------------------------------------------------------

/** Réglages du device, constants sur la durée d'un pas. */
export interface VThermConfig {
  /** Mode sécurité : quoi faire quand le capteur de pièce se tait (voir lib/safety.mts). */
  safety: SafetyParams;

  tpi: TpiParams;
  slope: SlopeParams;
  window: WindowParams;
  presetTemps: PresetTemps;
  awayTemps: AwayTemps;
  motion: MotionConfig;
  regulationMode: RegulationMode;
  expertRegulation: RegulationParams;
  /** Ouverture minimale quand la chauffe démarre, en %. Ne s'applique pas à `on_percent` nul. */
  minOpeningDegree: number;
  maxOpeningDegree: number;
  /** Ouverture commandée sous le seuil : `100 − maxClosingDegree`, et non zéro (SPEC §4.1). */
  maxClosingDegree: number;
  /** Fraction 0..1 sur l'échelle de `on_percent`. En dessous, la vanne est considérée fermée. */
  openingThreshold: number;
  /** Variation minimale, en points de %, pour réécrire la vanne. */
  regulationThreshold: number;
  /** Variation minimale d'offset, en °C, pour réécrire la consigne. */
  autoRegulationDtemp: number;
  /**
   * Compensation par la mesure de l'émetteur (SPEC §5.2bis) : la consigne envoyée reprend l'écart
   * entre ce que la tête mesure et ce que mesure la pièce. Absent = faux, le comportement d'avant.
   */
  useDeviceTemp?: boolean;
  autoRegulationPeriodMin: number;
  /**
   * Période nominale de recalcul, en minutes. Le noyau n'en fait PAS une horloge : elle sert
   * uniquement d'unité pour pondérer l'accumulation de l'auto-régulation (`dtCycles`), afin qu'un
   * pas déclenché hors cycle ne pèse pas autant qu'un cycle complet.
   */
  cycleMin: number;
  /**
   * Durée minimale de marche du mode `switch`, en secondes (garde `minActivationSec` de VT).
   * `cycleMin` sert de longueur de cycle aux deux modes : c'est la même période de recalcul.
   */
  minActivationSec: number;
  /** Durée minimale d'arrêt du mode `switch`, en secondes. */
  minDeactivationSec: number;
  /** SPEC §9.1 : un device peut refuser d'obéir au mode central. */
  useCentralMode: boolean;
  /**
   * Avance maximale de la préchauffe, en minutes (SPEC §14). C'est aussi la largeur de la fenêtre
   * où un changement manuel annule une cible. Absent = défaut.
   */
  preheatMaxLeadMin?: number;
  /**
   * Délai avant absence, en minutes : un capteur de présence passé à « absent » ne l'est qu'après
   * ce temps sans nouvelle détection. Ne s'applique ni au forçage par Flow ni à la présence de
   * Homey. Absent = défaut.
   */
  presenceOffDelayMin?: number;
}

/** Instantané du monde à l'instant T. Aucune de ces valeurs n'est lue par le noyau lui-même. */
export interface VThermInputs {
  roomTemp: Reading<number> | null;
  /**
   * Vrai dès qu'un capteur de pièce est DÉSIGNÉ, même s'il ne rend rien.
   *
   * Distinct de `roomTemp !== null`, et la distinction n'est pas théorique : une liaison dont
   * l'appareil a été ré-appairé rend `null` comme une absence de capteur. Déduire l'un de l'autre
   * faisait passer une liaison orpheline pour une configuration incomplète, donc hors du mode
   * sécurité — un capteur qui disparaît pour de bon était le seul cas que la sécurité ne couvrait
   * pas.
   */
  roomSensorBound: boolean;
  outdoorTemp: Reading<number> | null;
  windowContact: Reading<boolean> | null;
  motion: Reading<boolean> | null;
  presence: Reading<boolean> | null;
  emitterHeating: Reading<boolean> | null;
  /**
   * Vrai quand l'émetteur, détecté et joignable, n'expose AUCUNE capability d'état de chauffe.
   *
   * Distinct de `emitterHeating === null`, qui confond « il ne sait pas le dire » et « sa lecture
   * s'est tue ». Une TRVZB appairée sur le Zigbee de Homey ne sait pas le dire, jamais : sans ce
   * drapeau sa demande restait `unknown` à vie, et la chaudière ne démarrait pour aucune pièce.
   * En mode consigne, la puissance calculée tient alors lieu de demande. Absent = faux.
   */
  emitterLacksHeatingState?: boolean;
  /**
   * L'état de chaque tête, pour la seule détection de divergence en mode interrupteur.
   *
   * `emitterHeating` juste au-dessus est l'agrégat — « cette pièce est-elle chauffée » — et c'est
   * lui qui décide de la demande. Il ne peut pas servir ici : sur des têtes déphasées, il vaut
   * `true` dès qu'une seule chauffe, et le comparer à l'état commandé d'une AUTRE tête ferait voir
   * une divergence permanente, donc une réécriture à chaque pas sur tous les relais du groupe.
   *
   * Absent ou plus court que le groupe : la divergence n'est simplement pas détectée sur les têtes
   * manquantes. C'est le comportement d'un émetteur qui ne rapporte pas son état, et il est sûr —
   * on écrit alors sur bascule réelle, comme avant.
   */
  emitterHeatingHeads?: readonly (Reading<boolean> | null)[];
  /**
   * Température mesurée par l'émetteur lui-même — moyenne des têtes pour un groupe. Ne sert qu'à la
   * compensation de la SPEC §5.2bis. `null` (ou absent) : il n'en expose pas, elle est trop vieille,
   * ou la synchronisation MQTT du capteur de pièce corrige déjà sa mesure.
   */
  emitterLocalTemp?: Reading<number> | null;
  /** Décidé par le groupe d'émetteurs : `valve` seulement si tous le supportent (PLAN lot 4). */
  emitterMode: EmitterMode;
  /**
   * Nombre de têtes derrière ce thermostat. Absent = une seule, ce qu'est l'immense majorité.
   *
   * Il n'entre dans le noyau que pour le découpage temporel : c'est la seule décision qui doit
   * produire une commande DIFFÉRENTE par tête. Tout le reste — TPI, régulation, fenêtre, presets —
   * raisonne sur la pièce, qui n'a qu'une température et qu'une consigne quel que soit le nombre
   * de radiateurs qui la chauffent.
   */
  emitterCount?: number;
  /** `auto` quand aucun appareil central n'existe — c'est le défaut, pas un cas particulier. */
  centralMode: CentralMode;
  onoff: boolean;
  /** Action Flow « ignorer la fenêtre » (SPEC §6.3). */
  windowBypass: boolean;
  /**
   * Le capteur de pièce est l'un des émetteurs : une tête utilisée comme thermomètre mesure au
   * radiateur, et la vitesse de montée qu'on y lirait n'est pas celle de la pièce. L'apprentissage
   * de la préchauffe est alors suspendu. Absent = faux.
   */
  roomSensorIsEmitter?: boolean;
}

/**
 * Demande de chaleur remontée à l'agrégateur chaudière.
 *
 * `unknown` est une valeur à part entière et non un `false` déguisé : avec un `boolean`, quelqu'un
 * finira par défauter un manquant à `true` et allumera une chaudière sur de l'inconnu.
 */
export type Demand =
  | { kind: 'active'; percent: number }
  | { kind: 'inactive' }
  | { kind: 'unknown' };

/**
 * Déclencheurs Flow (SPEC §10). Décider qu'un événement doit partir est une décision métier :
 * elle appartient au noyau, pas à un `if (prev !== next)` dans un fichier de driver.
 */
export type VThermEvent =
  | { kind: 'preset_changed'; preset: Preset }
  | { kind: 'state_changed'; state: EffectiveState }
  | { kind: 'window_opened' }
  | { kind: 'window_closed' }
  | { kind: 'demand_started'; percent: number }
  | { kind: 'demand_stopped' }
  /**
   * Le capteur de pièce ne dit plus rien d'exploitable et la régulation est suspendue.
   * C'est le seul avertissement que l'utilisateur recevra qu'une pile est vide : sans lui, une
   * pièce cesse simplement d'être chauffée, en silence, jusqu'à ce que quelqu'un ait froid.
   */
  | { kind: 'sensor_quiet' }
  | { kind: 'sensor_recovered' }
  /**
   * Une cible de préchauffe vient de basculer son preset, `leadMin` minutes avant `atMs` — zéro
   * quand elle bascule à l'heure ou en retard (retour d'un arrêt de l'app).
   */
  | { kind: 'preheat_started'; preset: PreheatPreset; atMs: number; leadMin: number };

/**
 * Avertissement à afficher sur l'appareil, sous forme de CLÉ de traduction.
 *
 * `lib/` est pur : il ne connaît aucune langue et ne peut donc pas rendre une phrase. C'est
 * `runtime/participants.mts` qui traduit. Les trois cas sont distincts et ne se disent pas de la
 * même façon — en particulier, le mode sécurité ENVOIE une commande, contrairement aux deux autres.
 */
export type VThermWarning =
  /** Aucun capteur de pièce n'est désigné : défaut de configuration, pas panne. */
  | 'no_sensor'
  /** Capteur désigné mais muet, et le mode sécurité ne s'applique pas : régulation suspendue. */
  | 'sensor_stale'
  /** Capteur muet, mode sécurité actif : une puissance de repli est bel et bien commandée. */
  | 'sensor_stale_safety';

export interface VThermOutputs {
  stateLabel: EffectiveState;
  /** `null` = ne rien écrire (valeur dédupliquée, ou régulation suspendue). */
  setpointToEmitter: number | null;
  /** `null` = mode consigne, ou rien à écrire. */
  valvePercent: number | null;
  /**
   * État à commander sur chaque émetteur de type interrupteur, dans l'ordre des têtes.
   *
   * `null` en tête de tout : l'émetteur n'est pas un interrupteur, il n'y a rien à découper. `null`
   * à une position : CETTE tête-là n'a rien à recevoir à ce pas. Rempli seulement quand la bascule
   * a réellement lieu, ou qu'aucune commande n'est encore partie sur cette tête. Réaffirmer à
   * chaque pas un relais déjà dans le bon état l'userait autant qu'une vraie commutation — un
   * contacteur a une durée de vie qui se compte en commutations, pas en heures.
   *
   * Les têtes d'un même groupe sont DÉPHASÉES : leurs entrées diffèrent au même instant, et c'est
   * exactement ce qui évite que trois convecteurs tirent ensemble (voir `lib/dutyCycle.mts`).
   */
  switchOn: readonly (boolean | null)[] | null;
  /** Fraction 0..1. `vtherm_power_percent` en est le centuple. */
  onPercent: number;
  slopePerHour: number | null;
  /** Consigne calculée pour l'émetteur, publiée même quand la déduplication retient l'écriture. */
  regulatedSetpoint: number | null;
  demand: Demand;
  /**
   * À publier tel quel. Une clé ABSENTE signifie « valeur non calculable à ce pas » : la capability
   * garde alors sa valeur précédente. C'est le mécanisme du gel de sortie sur capteur muet — publier
   * un 0 de remplacement serait un mensonge affiché à l'utilisateur.
   */
  capabilities: Record<string, number | boolean | string>;
  events: VThermEvent[];
  /** Prochain instant où une décision changera sans nouvelle entrée. Remplace TOUS les `setTimeout`. */
  wakeUpAtMs: number | null;
  /** Clé de traduction, jamais une phrase : voir `VThermWarning`. */
  warning: VThermWarning | null;
}
