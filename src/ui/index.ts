import type { BootstrapView } from '../rendering';
export { createRenderingView } from './rendering-view';
export { createDiagnosticsPanel } from './diagnostics-panel';
export {
  GAME_SHELL_HOST_REFRESH_MS,
  GAME_SHELL_HOST_VERSION,
  createGameShellHost,
} from './game-shell-host';
export type {
  GameShellFile,
  GameShellFileResult,
  GameShellHost,
  GameShellHostOptions,
  GameShellHostStats,
  GameShellSaveStatus,
} from './game-shell-host';

export function createBootstrapView(root: HTMLDivElement): BootstrapView {
  const title = document.createElement('h1');
  title.textContent = 'Self Driving Academy';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const engine = document.createElement('p');
  root.append(title, status, engine);
  return {
    show: (presentation) => {
      status.textContent = presentation.status;
      engine.textContent = presentation.engineLabel;
    },
    dispose: () => {
      title.remove();
      status.remove();
      engine.remove();
    },
  };
}

export { createControlModeHud, CONTROL_MODE_HUD_LIMITS } from './control-mode-hud';
export type { ControlModeHudView } from './control-mode-hud';
export {
  AUDIO_FEEDBACK_INDICATOR_LIMITS,
  AUDIO_FEEDBACK_INDICATOR_VERSION,
  createAudioFeedbackIndicator,
} from './audio-feedback-indicator';
export type {
  AudioFeedbackIndicator,
  AudioFeedbackIndicatorAdapter,
  AudioFeedbackIndicatorStats,
} from './audio-feedback-indicator';
export * from './recovery-hud';
export { createTaxiHud } from './taxi-hud';
export { createMissionTutorialPanel } from './mission-tutorial';
export type { MissionTutorialPanel, TutorialPanelIntents } from './mission-tutorial';
export {
  TUTORIAL_PANEL_LIMITS,
  TUTORIAL_PANEL_TEXT,
  TUTORIAL_PANEL_VERSION,
  parseTutorialPanelSnapshot,
  projectTutorialPanel,
  tutorialPanelActions,
} from './mission-tutorial-format';
export type {
  TutorialPanelAction,
  TutorialPanelButton,
  TutorialPanelProjection,
  TutorialPanelSnapshot,
} from './mission-tutorial-format';
export { createMinimap } from './minimap';
export type { MinimapOptions } from './minimap';
export { createLiveMinimap, LIVE_MINIMAP_VERSION } from './minimap-live';
export type { LiveMinimap, LiveMinimapOptions } from './minimap-live';
export {
  createMinimapIncidentLayer,
  MINIMAP_INCIDENT_LIMITS,
  MINIMAP_INCIDENTS_VERSION,
  parseMinimapIncidentSnapshot,
  projectMinimapIncidents,
} from './minimap-incidents';
export type {
  MinimapIncident,
  MinimapIncidentHealth,
  MinimapIncidentKind,
  MinimapIncidentLayer,
  MinimapIncidentLayerOptions,
  MinimapIncidentMarker,
  MinimapIncidentsProjection,
  MinimapIncidentSnapshot,
} from './minimap-incidents';
export {
  createPassengerVisualPresenter,
  PASSENGER_VISUAL_ADAPTER_LIMITS,
} from './passenger-visual';
export type {
  PassengerMarkerCommand,
  PassengerVisualAdapter,
  PassengerVisualPort,
  PassengerVisualStats,
} from './passenger-visual';
export {
  PASSENGER_MARKER_OMISSION_REASONS,
  PASSENGER_PHASE_MARKERS,
  PASSENGER_STATE_PHASES,
  PASSENGER_VISUAL_FRAME_FIELDS,
  PASSENGER_VISUAL_LIMITS,
  PASSENGER_VISUAL_VERSION,
  parsePassengerVisualFrame,
  passengerMarkerId,
  passengerMarkerRoles,
  passengerVisualPhases,
  passengerVisualSignature,
} from './passenger-visual-format';
export type {
  PassengerMarker,
  PassengerMarkerLabel,
  PassengerMarkerOmission,
  PassengerMarkerOmissionReason,
  PassengerMarkerRole,
  PassengerVisualFrame,
  PassengerVisualLabels,
  PassengerVisualPhase,
} from './passenger-visual-format';
export { createFleetPanel } from './fleet-panel';
export type { FleetPanel, FleetPanelOptions } from './fleet-panel';
export { createFleetSelectionPanel } from './fleet-selection-panel';
export type {
  FleetSelectionPanel,
  FleetSelectionPanelOptions,
  FleetSelectionPanelSnapshot,
  FleetSelectionPanelStats,
} from './fleet-selection-panel';
export {
  LIVE_RIDES_PANEL_REFRESH_HZ,
  LIVE_RIDES_PANEL_VERSION,
  createLiveRidesPanel,
} from './live-rides-panel';
export type {
  LiveRidesPanel,
  LiveRidesPanelOptions,
  LiveRidesPanelStats,
} from './live-rides-panel';
export { LIVE_RIDE_MARKERS_VERSION, createLiveRideMarkerLayer } from './live-ride-markers';
export type {
  LiveRideMarkerCamera,
  LiveRideMarkerLayer,
  LiveRideMarkerLayerStats,
} from './live-ride-markers';
export {
  LIVE_ECONOMY_SERVICE_VERSION,
  LIVE_ECONOMY_TEXT,
  LIVE_ECONOMY_UI_VERSION,
  emptyLiveEconomyView,
  parseLiveEconomySnapshot,
  projectLiveEconomy,
} from './live-economy-format';
export type { LiveEconomyPeriodView, LiveEconomyView } from './live-economy-format';
export { LIVE_ECONOMY_HUD_REFRESH_MS, createLiveEconomyHud } from './live-economy-hud';
export type {
  LiveEconomyHud,
  LiveEconomyHudOptions,
  LiveEconomyHudStats,
  LiveEconomyHudStatus,
} from './live-economy-hud';
export { createProfilePanel } from './profile-panel';
export type { ProfilePanel, ProfilePanelOptions } from './profile-panel';
export {
  LIVE_LEARNING_PROFILE_VERSION,
  createLiveLearningProfilePanel,
} from './live-learning-profile';
export type {
  LiveLearningProfileAdapter,
  LiveLearningProfileFrame,
  LiveLearningProfileOptions,
  LiveLearningProfilePanel,
  LiveLearningProfileStats,
  LiveProfileImportConfirmView,
  LiveProfileImportPreviewView,
} from './live-learning-profile';
export { createLearningNotifications } from './learning-notifications';
export type {
  LearningNotificationAnnouncer,
  LearningNotifications,
  LearningNotificationsOptions,
  LearningNotificationPushResult,
  LearningNotificationPushStatus,
} from './learning-notifications';
export {
  LEARNING_NOTIFICATION_LIMITS,
  LEARNING_NOTIFICATION_POLICY,
  LEARNING_NOTIFICATION_VERSION,
  createLearningNotificationState,
  dismissLearningNotification,
  expireLearningNotifications,
  formatLearningNotificationNumber,
  isLearningNotificationStale,
  learningNotificationDedupeKey,
  learningNotificationFailureKinds,
  learningNotificationKindView,
  learningNotificationKinds,
  learningNotificationMissingStates,
  learningNotificationModes,
  learningNotificationSoundCues,
  parseLearningNotificationEvent,
  projectLearningNotifications,
  reduceLearningNotifications,
} from './learning-notification-format';
export type {
  LearningNotificationAnalyzing,
  LearningNotificationCancelled,
  LearningNotificationCounters,
  LearningNotificationCounts,
  LearningNotificationCurrentJob,
  LearningNotificationDedupeRow,
  LearningNotificationEntry,
  LearningNotificationError,
  LearningNotificationEvent,
  LearningNotificationIdentity,
  LearningNotificationInsufficientEvidence,
  LearningNotificationInvalidated,
  LearningNotificationItem,
  LearningNotificationKind,
  LearningNotificationKindView,
  LearningNotificationMissingObservation,
  LearningNotificationMissingState,
  LearningNotificationMissingView,
  LearningNotificationMode,
  LearningNotificationNoChange,
  LearningNotificationPolicy,
  LearningNotificationPublished,
  LearningNotificationRejected,
  LearningNotificationResult,
  LearningNotificationSoundCue,
  LearningNotificationStale,
  LearningNotificationState,
  LearningNotificationView,
} from './learning-notification-format';
export { createLearningExplanationPanel } from './learning-explanation';
export type {
  LearningExplanationPanel,
  LearningExplanationPanelOptions,
  LearningExplanationUpdateStatus,
} from './learning-explanation';
export {
  LEARNING_EXPLANATION_LIMITS,
  LEARNING_EXPLANATION_NO_CHANGE_TEXT,
  LEARNING_EXPLANATION_NO_VERSION_TEXT,
  LEARNING_EXPLANATION_VERSION,
  createLearningExplanationSnapshot,
  formatLearningExplanationDelta,
  formatLearningExplanationNumber,
  learningExplanationConfidenceStates,
  learningExplanationModes,
  learningExplanationNoChangeReasons,
  learningExplanationStatusView,
  learningExplanationStatuses,
  learningExplanationUnitLabel,
  learningExplanationUncertainties,
  parseLearningExplanationSnapshot,
  projectLearningExplanation,
} from './learning-explanation-format';
export type {
  LearningExplanationChange,
  LearningExplanationChangeRow,
  LearningExplanationConfidenceState,
  LearningExplanationCounts,
  LearningExplanationFrame,
  LearningExplanationMissingView,
  LearningExplanationMode,
  LearningExplanationNoChangeReason,
  LearningExplanationSnapshot,
  LearningExplanationStatus,
  LearningExplanationStatusView,
  LearningExplanationUncertainty,
  LearningExplanationView,
} from './learning-explanation-format';
export { createProfileHistoryPanel } from './profile-history';
export type {
  ProfileHistoryOptions,
  ProfileHistoryPanel,
  ProfileHistoryRestoreResult,
} from './profile-history';
export {
  PROFILE_HISTORY_AVAILABLE_TEXT,
  PROFILE_HISTORY_CHANGE_WITHOUT_REASON,
  PROFILE_HISTORY_CONFIRM_LABEL,
  PROFILE_HISTORY_CONFIRM_RULE,
  PROFILE_HISTORY_EMPTY_DETAIL,
  PROFILE_HISTORY_EMPTY_TEXT,
  PROFILE_HISTORY_INCOMPATIBILITY_LABELS,
  PROFILE_HISTORY_LIMITS,
  PROFILE_HISTORY_NO_CHANGES,
  PROFILE_HISTORY_NOT_CONNECTED,
  PROFILE_HISTORY_PREVIEW_EMPTY,
  PROFILE_HISTORY_PREVIEW_MISSING,
  PROFILE_HISTORY_PREVIEW_SAME,
  PROFILE_HISTORY_RESTORE_LABEL,
  PROFILE_HISTORY_RESTORE_REASON_LABELS,
  PROFILE_HISTORY_VERSION,
  deriveProfileHistoryChanges,
  parseProfileHistorySnapshot,
  projectProfileHistory,
  profileHistoryIncompatibilities,
  profileHistoryRestoreReasons,
} from './profile-history-format';
export type {
  ProfileHistoryAction,
  ProfileHistoryChange,
  ProfileHistoryChangeDerivation,
  ProfileHistoryChangeRow,
  ProfileHistoryChangeSource,
  ProfileHistoryCounts,
  ProfileHistoryEntry,
  ProfileHistoryIncompatibility,
  ProfileHistoryOrigin,
  ProfileHistoryPreview,
  ProfileHistoryPreviewView,
  ProfileHistoryRestoreReason,
  ProfileHistoryRestoreState,
  ProfileHistoryRestoreView,
  ProfileHistoryRow,
  ProfileHistorySnapshot,
  ProfileHistoryVersionValues,
  ProfileHistoryView,
} from './profile-history-format';
export { createMapSelectionOverlay } from './map-selection';
export type { MapSelectionOptions, MapSelectionOverlay } from './map-selection';
export {
  createKeyRemappingPanel,
  KEY_REMAPPING_CANCEL_LABEL,
  KEY_REMAPPING_CAPTURE_PROMPT,
  KEY_REMAPPING_NOTE,
  KEY_REMAPPING_PANEL_LIMITS,
  KEY_REMAPPING_RESET_CONFIRM_LABEL,
  KEY_REMAPPING_RESET_LABEL,
  KEY_REMAPPING_SAVE_LABEL,
} from './key-remapping';
export type { KeyRemappingPanel, KeyRemappingPanelOptions } from './key-remapping';
export {
  createKeyRemappingDraft,
  clearBinding,
  formatKeyCode,
  isCriticalKeyAction,
  isSupportedKeyCode,
  KEY_REMAPPING_ACTIONS,
  KEY_REMAPPING_CODE_PATTERN,
  KEY_REMAPPING_CRITICAL_ACTIONS,
  KEY_REMAPPING_LABELS,
  KEY_REMAPPING_LIMITS,
  KEY_REMAPPING_MODIFIER_ONLY,
  KEY_REMAPPING_REJECTIONS,
  KEY_REMAPPING_REJECTION_LABELS,
  KEY_REMAPPING_RESERVED_CODES,
  KEY_REMAPPING_STATE_LABELS,
  KEY_REMAPPING_STATE_SYMBOLS,
  KEY_REMAPPING_VERSION,
  keyRemappingBindings,
  keyRemappingHasChanges,
  normalizeKeyCode,
  parseKeyRemappingDraft,
  projectKeyRemapping,
  resetBindings,
  revertBindings,
  setBinding,
} from './key-remapping-format';
export type {
  KeyRemappingAction,
  KeyRemappingCodeAccepted,
  KeyRemappingCodeRejected,
  KeyRemappingCodeResult,
  KeyRemappingConflict,
  KeyRemappingDraft,
  KeyRemappingDraftInput,
  KeyRemappingProjection,
  KeyRemappingRejection,
  KeyRemappingResult,
  KeyRemappingRow,
  KeyRemappingRowState,
  KeyRemappingSaveState,
  KeyRemappingStatus,
} from './key-remapping-format';
export {
  createGameSettingsPanel,
  GAME_SETTINGS_AUDIO_TEXT,
  GAME_SETTINGS_CANCEL_LABEL,
  GAME_SETTINGS_DESCRIPTION,
  GAME_SETTINGS_PANEL_LIMITS,
  GAME_SETTINGS_RESET_CONFIRM_LABEL,
  GAME_SETTINGS_RESET_LABEL,
  GAME_SETTINGS_SAVE_LABEL,
  GAME_SETTINGS_TITLE,
} from './game-settings';
export type { GameSettingsPanel, GameSettingsPanelOptions } from './game-settings';
export {
  createGameSettingsDraft,
  FEET_PER_METER,
  formatDistanceDisplay,
  formatSpeedDisplay,
  gameSettingsRangeIssues,
  gameSettingsRuntimeCandidate,
  GAME_SETTINGS_AUDIO,
  GAME_SETTINGS_AUDIO_LABEL,
  GAME_SETTINGS_AUDIO_REASON,
  GAME_SETTINGS_BACKEND_LABELS,
  GAME_SETTINGS_CAMERA_LABELS,
  GAME_SETTINGS_COMFORT_FIELDS,
  GAME_SETTINGS_COMFORT_LABELS,
  GAME_SETTINGS_ISSUE_LABELS,
  GAME_SETTINGS_POLICY,
  GAME_SETTINGS_PRESET_LABELS,
  GAME_SETTINGS_RANGES,
  GAME_SETTINGS_SAVE_STATE_LABELS,
  GAME_SETTINGS_SECTIONS,
  GAME_SETTINGS_SECTION_LABELS,
  GAME_SETTINGS_STYLE_EDITOR_SEPARATE,
  GAME_SETTINGS_UNIT_LABELS,
  GAME_SETTINGS_VERSION,
  KMH_PER_MPS,
  METERS_PER_FOOT,
  parseGameSettingsDraft,
  projectGameSettings,
  resetGameSettingsDraft,
  revertGameSettingsDraft,
  setCameraMode,
  setComfortValues,
  setDisplayUnits,
  setGraphics,
  unitPreview,
} from './game-settings-format';
export type {
  GameSettingsAudio,
  GameSettingsCameraMode,
  GameSettingsComfortField,
  GameSettingsDistanceDisplay,
  GameSettingsDraft,
  GameSettingsDraftInput,
  GameSettingsGraphics,
  GameSettingsInvalidField,
  GameSettingsIssue,
  GameSettingsProjection,
  GameSettingsSaveState,
  GameSettingsSection,
  GameSettingsSectionChange,
  GameSettingsSpeedDisplay,
  GameSettingsUnitPreview,
  GameSettingsUnits,
  GameSettingsValues,
} from './game-settings-format';
export {
  hitTestMapMarker,
  MAP_SELECTION_LIMITS,
  MAP_SELECTION_VERSION,
  parseMapSelectionSnapshot,
  projectMapSelection,
} from './map-selection-format';
export type {
  MapMarkerHit,
  MapMarkerHitOptions,
  MapMarkerProjection,
  MapSelectionCounts,
  MapSelectionKind,
  MapSelectionPositionM,
  MapSelectionProjection,
  MapSelectionProjectionOptions,
  MapSelectionSnapshot,
  MapSelectionVehicle,
} from './map-selection-format';
export {
  FLEET_SELECTION_FILTERS,
  FLEET_SELECTION_FILTER_LABELS,
  FLEET_SELECTION_LIMITS,
  FLEET_SELECTION_STATE_LABELS,
  FLEET_SELECTION_VERSION,
  parseFleetSelectionSnapshot,
  projectFleetSelection,
} from './fleet-selection-format';
export type {
  FleetSelectionCounts,
  FleetSelectionFilter,
  FleetSelectionKind,
  FleetSelectionRow,
  FleetSelectionSnapshot,
  FleetSelectionState,
  FleetSelectionVehicle,
  FleetSelectionView,
} from './fleet-selection-format';
export {
  fleetPanelBlockedSignature,
  FLEET_PANEL_FILTERS,
  FLEET_PANEL_FILTER_LABELS,
  FLEET_PANEL_LIMITS,
  FLEET_PANEL_SORTS,
  FLEET_PANEL_SORT_LABELS,
  FLEET_PANEL_VERSION,
  parseFleetPanelSnapshot,
  projectFleetPanel,
} from './fleet-panel-format';
export type {
  FleetPanelCounts,
  FleetPanelEta,
  FleetPanelEtaStatus,
  FleetPanelFilter,
  FleetPanelProjectionOptions,
  FleetPanelRide,
  FleetPanelRow,
  FleetPanelRowState,
  FleetPanelServiceState,
  FleetPanelSnapshot,
  FleetPanelSort,
  FleetPanelTaxi,
  FleetPanelView,
} from './fleet-panel-format';
export {
  PROFILE_PANEL_ILLUSTRATIVE_BANNER,
  PROFILE_PANEL_LIMITS,
  PROFILE_PANEL_VERSION,
  createIllustrativeProfilePanel,
  formatProfilePanelNumber,
  isProfilePanelReserved,
  parseProfilePanelSnapshot,
  profilePanelUnitLabel,
  projectProfilePanel,
} from './profile-panel-format';
export type {
  ProfilePanelCounts,
  ProfilePanelDelta,
  ProfilePanelDeltaChange,
  ProfilePanelDeltaRow,
  ProfilePanelDeltaView,
  ProfilePanelIllustrativeInput,
  ProfilePanelParameter,
  ProfilePanelProfileIdentity,
  ProfilePanelReason,
  ProfilePanelRow,
  ProfilePanelSection,
  ProfilePanelSnapshot,
  ProfilePanelSource,
  ProfilePanelStatus,
  ProfilePanelView,
} from './profile-panel-format';
export {
  createMinimapScene,
  createMinimapTransform,
  MINIMAP_LIMITS,
  MINIMAP_ROUTE_REASONS,
  MINIMAP_VERSION,
  paintMinimapLayer,
  parseMinimapFrame,
  projectMinimap,
  projectMinimapPoint,
} from './minimap-format';
export type {
  MinimapAreaCommand,
  MinimapBounds,
  MinimapContext,
  MinimapDynamicCommand,
  MinimapFrame,
  MinimapFrameRide,
  MinimapFrameRoute,
  MinimapFrameTaxi,
  MinimapGeometry,
  MinimapIntersectionGeometry,
  MinimapLaneGeometry,
  MinimapLayer,
  MinimapLeg,
  MinimapMarker,
  MinimapMarkerRole,
  MinimapMovementGeometry,
  MinimapPointM,
  MinimapPointPx,
  MinimapPositionM,
  MinimapProjection,
  MinimapRoadCommand,
  MinimapRouteCommand,
  MinimapRouteReason,
  MinimapRouteStatus,
  MinimapScene,
  MinimapSceneStats,
  MinimapServiceState,
  MinimapStaticCommand,
  MinimapTransform,
  MinimapZoneGeometry,
} from './minimap-format';
export {
  formatDuration,
  formatDistanceM,
  formatEtaRange,
  formatSpeedKmh,
  modeView,
  parseTaxiHudSnapshot,
  projectTaxiHud,
  rideStageView,
  rideStanceView,
  sessionView,
  TAXI_HUD_LIMITS,
  TAXI_HUD_VERSION,
} from './taxi-hud-format';
export type {
  TaxiHudDetail,
  TaxiHudEta,
  TaxiHudEtaStatus,
  TaxiHudModeView,
  TaxiHudProjection,
  TaxiHudRide,
  TaxiHudServiceState,
  TaxiHudSession,
  TaxiHudSessionKind,
  TaxiHudSessionView,
  TaxiHudSnapshot,
  TaxiHudSpeedView,
  TaxiHudStanceKey,
  TaxiHudStanceView,
  TaxiHudStageView,
  TaxiHudTaxi,
} from './taxi-hud-format';
export { createCityDashboard } from './city-dashboard';
export type { CityDashboard, CityDashboardOptions } from './city-dashboard';
export {
  CITY_DASHBOARD_PANEL_REFRESH_MS,
  CITY_DASHBOARD_PANEL_VERSION,
  createCityDashboardPanel,
} from './city-dashboard-panel';
export type {
  CityDashboardPanel,
  CityDashboardPanelAdapter,
  CityDashboardPanelOptions,
  CityDashboardPanelStats,
  CityDashboardPanelStatus,
} from './city-dashboard-panel';
export {
  CITY_DASHBOARD_LIMITS,
  CITY_DASHBOARD_NO_INCIDENT,
  CITY_DASHBOARD_UNAVAILABLE_POSITION,
  CITY_DASHBOARD_UNAVAILABLE_VALUE,
  CITY_DASHBOARD_VERSION,
  CITY_FOCUS_UNAVAILABLE_REASONS,
  CITY_INCIDENT_KINDS,
  CITY_INCIDENT_KIND_LABELS,
  CITY_INCIDENT_SEVERITIES,
  CITY_INCIDENT_SEVERITY_LABELS,
  CITY_METRIC_IDS,
  CITY_METRIC_LABELS,
  CITY_METRIC_REASONS,
  CITY_METRIC_REASON_LABELS,
  CITY_METRIC_STATES,
  CITY_METRIC_STATE_LABELS,
  CITY_METRIC_UNITS,
  CITY_METRIC_UNIT_BY_ID,
  CITY_METRIC_UNIT_LABELS,
  cityDashboardIncidentSignature,
  cityExposureView,
  cityIncidentRow,
  cityMetricView,
  compareCityIncidents,
  parseCityDashboardSnapshot,
  projectCityDashboard,
  selectIncident,
} from './city-dashboard-format';
export type {
  CityDashboardCounts,
  CityDashboardSnapshot,
  CityDashboardView,
  CityDrilldownReason,
  CityDrilldownStatus,
  CityExposure,
  CityExposureView,
  CityFocusIntent,
  CityFocusUnavailableReason,
  CityIncident,
  CityIncidentDrilldown,
  CityIncidentKind,
  CityIncidentPositionM,
  CityIncidentRow,
  CityIncidentSelection,
  CityIncidentSeverity,
  CityMetric,
  CityMetricId,
  CityMetricObservation,
  CityMetricReason,
  CityMetricState,
  CityMetricUnit,
  CityMetricView,
} from './city-dashboard-format';
export {
  ACCESSIBILITY_CONTRAST_REQUIREMENTS,
  ACCESSIBILITY_ISSUE_CODES,
  ACCESSIBILITY_TOKENS,
  ACCESSIBILITY_VERSION,
  PANEL_IDS,
  PANEL_SURFACES,
  auditPanelAccessibility,
  contrastRatio,
  drivingBlockReason,
  drivingKeysBlocked,
  panelDescriptor,
  planPanelTraversal,
  relativeLuminance,
  requiredContrast,
} from './accessibility-format';
export type {
  AccessibilityAudit,
  AccessibilityContrastMeasurement,
  AccessibilityIssue,
  AccessibilityIssueCode,
  AccessibilityMode,
  AccessibilityPanelAudit,
  AccessibilityTokens,
  ContrastTarget,
  DrivingBlockReason,
  PanelContrastPair,
  PanelControlDescriptor,
  PanelControlRole,
  PanelFocusVisible,
  PanelId,
  PanelRole,
  PanelSurfaceDescriptor,
  PanelSurfaceKind,
  PanelTraversalPlan,
  PanelTraversalStep,
} from './accessibility-format';
export {
  PANEL_FOCUSABLE_SELECTOR,
  PANEL_FOCUS_VERSION,
  createPanelFocusController,
  focusableControls,
} from './panel-focus';
export type { PanelFocusController, PanelFocusOptions, PanelFocusStats } from './panel-focus';
export {
  RESPONSIVE_BREAKPOINTS,
  RESPONSIVE_LAYOUTS,
  RESPONSIVE_LAYOUT_VERSION,
  RESPONSIVE_MINIMUM_FLEET_HEIGHT_PX,
  RESPONSIVE_MINIMUM_FONT_PX,
  RESPONSIVE_MINIMUM_LINE_HEIGHT,
  RESPONSIVE_ROOT_FONT_PX,
  RESPONSIVE_SURFACE_IDS,
  assertNoOverlap,
  computeResponsiveLayout,
  essentialControls,
  findOverlaps,
  responsiveRegion,
  scrollableRegion,
  textLegibility,
} from './responsive-layout';
export type {
  EssentialControl,
  EssentialControlId,
  ResponsiveAnchor,
  ResponsiveLayout,
  ResponsiveOverlap,
  ResponsiveRect,
  ResponsiveRegion,
  ResponsiveScrollRules,
  ResponsiveSurface,
  ResponsiveSurfaceId,
  ResponsiveViewport,
  TextLegibility,
} from './responsive-layout';
export { CONTROL_SLIDERS_PANEL_LIMITS, createControlSlidersPanel } from './control-sliders';
export type {
  ControlSlidersCloseReason,
  ControlSlidersPanel,
  ControlSlidersPanelOptions,
} from './control-sliders';
export {
  applyControlSliderPreset,
  CONTROL_SLIDER_ENDS,
  CONTROL_SLIDER_FIELDS,
  CONTROL_SLIDER_HINTS,
  CONTROL_SLIDER_KEYBOARD,
  CONTROL_SLIDER_LABELS,
  CONTROL_SLIDER_PRESET_LABELS,
  CONTROL_SLIDER_PRESET_VALUES,
  CONTROL_SLIDER_PRESETS,
  CONTROL_SLIDER_RANGES,
  CONTROL_SLIDERS_CHROME_REM,
  CONTROL_SLIDERS_CITY_TAB,
  CONTROL_SLIDERS_CITY_TAB_LABEL,
  CONTROL_SLIDERS_CITY_TAB_REASON,
  CONTROL_SLIDERS_CONTROL_TAB,
  CONTROL_SLIDERS_DESCRIPTION,
  CONTROL_SLIDERS_ISSUE_CODES,
  CONTROL_SLIDERS_LAYOUTS,
  CONTROL_SLIDERS_POLICY,
  CONTROL_SLIDERS_ROW_REM,
  CONTROL_SLIDERS_SAVE_STATE_LABELS,
  CONTROL_SLIDERS_TITLE,
  CONTROL_SLIDERS_VERSION,
  CONTROL_SLIDERS_WRITE_HZ,
  CONTROL_SLIDERS_WRITE_INTERVAL_MS,
  controlSliderText,
  controlSliderValueText,
  controlSlidersIssueFor,
  controlSlidersIssues,
  controlSlidersLayout,
  controlSlidersRuntimeCandidate,
  createControlSlidersDraft,
  nudgeControlValue,
  parseControlSlidersDraft,
  projectControlSliders,
  resetControlSlidersDraft,
  revertControlSlidersDraft,
  setControlSliderValue,
  shouldWriteControlSliders,
} from './control-sliders-format';
export type {
  ControlSliderField,
  ControlSliderPreset,
  ControlSliderPresetDefinition,
  ControlSliderRange,
  ControlSliderRow,
  ControlSlidersDraft,
  ControlSlidersDraftInput,
  ControlSlidersIssue,
  ControlSlidersIssueCode,
  ControlSlidersLayout,
  ControlSlidersProjection,
  ControlSlidersSaveState,
} from './control-sliders-format';
export { createStyleSlidersTab, STYLE_SLIDERS_TAB_LIMITS } from './style-sliders';
export { createLiveSettingsPanel, LIVE_SETTINGS_PANEL_VERSION } from './live-settings';
export type {
  LiveSettingsPanel,
  LiveSettingsPanelOptions,
  LiveSettingsPanelStats,
  LiveSettingsTab,
} from './live-settings';
export type {
  StyleSlidersAction,
  StyleSlidersChrome,
  StyleSlidersTab,
  StyleSlidersTabOptions,
} from './style-sliders';
export {
  applyStyleSliderDraftChange,
  createStyleSlidersDraft,
  invalidateStyleSlidersSession,
  isStyleSliderField,
  kmhToMs,
  markStyleSlidersStale,
  msToKmh,
  parseStyleSlidersDraft,
  percentToProbability,
  probabilityToPercent,
  projectStyleSliders,
  rebaseStyleSlidersDraft,
  revertStyleSlidersDraft,
  roundStyleValue,
  sameStyleSlidersDraft,
  sameStyleSliderValues,
  setStyleSliderValue,
  shouldWriteStyleSliders,
  snapStyleSliderValue,
  STYLE_SLIDER_DEFINITIONS,
  STYLE_SLIDER_FIELDS,
  STYLE_SLIDER_PARAMETER_KEYS,
  STYLE_SLIDER_UNAVAILABLE,
  STYLE_SLIDERS_CHROME_REM,
  STYLE_SLIDERS_DESCRIPTION,
  STYLE_SLIDERS_HISTORY_ROWS,
  STYLE_SLIDERS_LAYOUTS,
  STYLE_SLIDERS_POLICY,
  STYLE_SLIDERS_PROVENANCE_NOTE,
  STYLE_SLIDERS_ROW_REM,
  STYLE_SLIDERS_SAVE_STATE_LABELS,
  STYLE_SLIDERS_TITLE,
  STYLE_SLIDERS_TUNING_MAP_VERSION,
  STYLE_SLIDERS_VERSION,
  STYLE_SLIDERS_WRITE_HZ,
  STYLE_SLIDERS_WRITE_INTERVAL_MS,
  styleSliderFromParameter,
  styleSliderParameterInRange,
  styleSlidersLayout,
  styleSliderText,
  styleSliderToParameter,
  styleSliderValueText,
  styleSlidersSignature,
} from './style-sliders-format';
export type {
  StyleParameterUnit,
  StyleSliderDefinition,
  StyleSliderField,
  StyleSliderRow,
  StyleSliderUnit,
  StyleSliderUnavailableReason,
  StyleSliderValues,
  StyleSliderVersionRef,
  StyleSlidersDraft,
  StyleSlidersDraftInput,
  StyleSlidersIssue,
  StyleSlidersLayout,
  StyleSlidersProjection,
  StyleSlidersSaveState,
} from './style-sliders-format';

export { createKpiHistoryPanel } from './kpi-history';
export type {
  KpiHistoryPanel,
  KpiHistoryPanelAdapter,
  KpiHistoryPanelOptions,
  KpiHistoryPanelStats,
  KpiHistoryRefreshStatus,
} from './kpi-history';
export {
  emptyKpiHistoryView,
  formatKpiHistoryAverage,
  formatKpiHistoryNumber,
  KPI_HISTORY_CHART_KEYS,
  KPI_HISTORY_CHART_TITLES,
  KPI_HISTORY_CHART_UNITS,
  KPI_HISTORY_TEXT,
  KPI_HISTORY_UI_VERSION,
  projectKpiHistory,
} from './kpi-history-format';
export type {
  KpiHistoryBarState,
  KpiHistoryChart,
  KpiHistoryChartBar,
  KpiHistoryChartGroup,
  KpiHistoryChartKey,
  KpiHistoryDownsamplingView,
  KpiHistoryMonthView,
  KpiHistoryProjectionView,
  KpiHistoryTable,
  KpiHistoryTotalsView,
  KpiHistoryView,
} from './kpi-history-format';

export { createCompanyDashboard, COMPANY_DASHBOARD_PANEL_VERSION } from './company-dashboard';
export type {
  CompanyDashboard,
  CompanyDashboardActionResult,
  CompanyDashboardActionStatus,
  CompanyDashboardOptions,
  CompanyDashboardRefreshStatus,
  CompanyDashboardStats,
} from './company-dashboard';
export {
  COMPANY_COST_CATEGORY_LABELS,
  COMPANY_DASHBOARD_REFRESH_MS,
  COMPANY_DASHBOARD_TEXT,
  COMPANY_DASHBOARD_UI_VERSION,
  COMPANY_DASHBOARD_WINDOW_MONTHS,
  COMPANY_OFFER_STATE_LABELS,
  COMPANY_REFUSAL_LABELS,
  emptyCompanyDashboardView,
  formatCompanyDashboardMoney,
  formatCompanyDashboardNumber,
  projectCompanyDashboard,
} from './company-dashboard-format';
export type {
  CompanyDashboardBar,
  CompanyDashboardBarSeries,
  CompanyDashboardBarState,
  CompanyDashboardChart,
  CompanyDashboardChartGroup,
  CompanyDashboardEffectView,
  CompanyDashboardMetricsView,
  CompanyDashboardMonthState,
  CompanyDashboardMonthView,
  CompanyDashboardOfferCard,
  CompanyDashboardRideLineView,
  CompanyDashboardRideView,
  CompanyDashboardTable,
  CompanyDashboardUpgradeCard,
  CompanyDashboardView,
} from './company-dashboard-format';

export { createMissionPanel } from './mission-panel';
export type {
  MissionPanel,
  MissionPanelAdapter,
  MissionPanelOptions,
  MissionPanelRefreshStatus,
  MissionPanelStats,
} from './mission-panel';
export {
  MISSION_PANEL_ATTEMPT_LABELS,
  MISSION_PANEL_ATTEMPT_STATES,
  MISSION_PANEL_CAMPAIGN_STATES,
  MISSION_PANEL_DIFFICULTIES,
  MISSION_PANEL_FAILURE_LABELS,
  MISSION_PANEL_FAILURE_REASONS,
  MISSION_PANEL_LIMITS,
  MISSION_PANEL_OBJECTIVE_KINDS,
  MISSION_PANEL_OBJECTIVE_LABELS,
  MISSION_PANEL_PROFILE_SOURCES,
  MISSION_PANEL_REWARD_KINDS,
  MISSION_PANEL_REWARD_LABELS,
  MISSION_PANEL_STATE_LABELS,
  MISSION_PANEL_TEXT,
  MISSION_PANEL_VERSION,
  composeMissionPanelSnapshot,
  emptyMissionPanelView,
  parseMissionPanelSnapshot,
  projectMissionPanel,
} from './mission-panel-format';
export type {
  MissionPanelAttempt,
  MissionPanelAttemptState,
  MissionPanelCampaignState,
  MissionPanelCounts,
  MissionPanelDifficultyTargets,
  MissionPanelMission,
  MissionPanelMissionView,
  MissionPanelObjective,
  MissionPanelObjectiveProgress,
  MissionPanelObjectiveView,
  MissionPanelReplay,
  MissionPanelReward,
  MissionPanelSnapshot,
  MissionPanelSources,
  MissionPanelView,
} from './mission-panel-format';

export { createDailyProgressPanel } from './daily-progress';
export type {
  DailyProgressPanel,
  DailyProgressPanelAdapter,
  DailyProgressPanelOptions,
  DailyProgressPanelStats,
  DailyProgressRefreshStatus,
} from './daily-progress';
export {
  DAILY_PROGRESS_CONFIG_REQUIREMENTS,
  DAILY_PROGRESS_DIFFICULTIES,
  DAILY_PROGRESS_MODE_LABELS,
  DAILY_PROGRESS_MODES,
  DAILY_PROGRESS_OBJECTIVE_KINDS,
  DAILY_PROGRESS_OBJECTIVE_LABELS,
  DAILY_PROGRESS_PANEL_LIMITS,
  DAILY_PROGRESS_PANEL_VERSION,
  DAILY_PROGRESS_PHASE_LABELS,
  DAILY_PROGRESS_PHASES,
  DAILY_PROGRESS_REASON_LABELS,
  DAILY_PROGRESS_REASONS,
  DAILY_PROGRESS_READ_VERSION,
  DAILY_PROGRESS_REQUIREMENT_LABELS,
  DAILY_PROGRESS_STATE_LABELS,
  DAILY_PROGRESS_STATES,
  DAILY_PROGRESS_TEXT,
  dailyProgressDateLabel,
  emptyDailyProgressView,
  formatDailyProgressInstant,
  formatDailyProgressOffset,
  parseDailyProgressSnapshot,
  projectDailyProgressPanel,
} from './daily-progress-format';
export type {
  DailyProgressCounters,
  DailyProgressInstance,
  DailyProgressInstanceView,
  DailyProgressPanelCounts,
  DailyProgressPanelObjectiveKind,
  DailyProgressPanelPhase,
  DailyProgressPanelReason,
  DailyProgressPanelRequirement,
  DailyProgressPanelState,
  DailyProgressPanelView,
  DailyProgressRide,
  DailyProgressSnapshot,
} from './daily-progress-format';

export { createLiveProgressPanel } from './live-progress-panel';
export type {
  LiveProgressPanel,
  LiveProgressPanelAdapter,
  LiveProgressPanelOptions,
  LiveProgressPanelStats,
  LiveProgressRefreshStatus,
} from './live-progress-panel';
export {
  LIVE_PROGRESS_CAUSE_LABELS,
  LIVE_PROGRESS_FORBIDDEN_FRAGMENTS,
  LIVE_PROGRESS_HISTORY_LIMIT,
  LIVE_PROGRESS_KINDS,
  LIVE_PROGRESS_READ_VERSION,
  LIVE_PROGRESS_UI_VERSION,
  emptyLiveProgressView,
  parseLiveProgressSnapshot,
  projectLiveProgressPanel,
} from './live-progress-format';
export type {
  LiveProgressCause,
  LiveProgressHistoryRow,
  LiveProgressKind,
  LiveProgressPanelView,
  LiveProgressPlayer,
  LiveProgressSnapshot,
  LiveProgressXpEntry,
  ParsedLiveProgressSnapshot,
} from './live-progress-format';

export { createKpiImpactHud } from './kpi-impact-hud';
export type {
  KpiImpactHud,
  KpiImpactHudAdapter,
  KpiImpactHudOptions,
  KpiImpactHudStats,
  KpiImpactHudStatus,
} from './kpi-impact-hud';
export {
  KPI_IMPACT_CONTROL_MODES,
  KPI_IMPACT_DIRECTIONS,
  KPI_IMPACT_FORBIDDEN_FRAGMENTS,
  KPI_IMPACT_INCIDENT_STATES,
  KPI_IMPACT_LIMITS,
  KPI_IMPACT_MISSION_STATES,
  KPI_IMPACT_PLANES,
  KPI_IMPACT_RATING_AVAILABILITY,
  KPI_IMPACT_SERVICE_VERSION,
  KPI_IMPACT_STATES,
  KPI_IMPACT_TEXT,
  KPI_IMPACT_TONES,
  KPI_IMPACT_UI_VERSION,
  assertNoXpLossMessages,
  composeKpiImpactSnapshot,
  emptyKpiImpactView,
  formatKpiImpactNumber,
  kpiImpactTexts,
  missionResultFromSettlement,
  parseKpiImpactSnapshot,
  projectKpiImpact,
} from './kpi-impact-format';
export type {
  KpiImpactControlMode,
  KpiImpactDirection,
  KpiImpactFidelity,
  KpiImpactIncidentState,
  KpiImpactMetricView,
  KpiImpactMissionResult,
  KpiImpactMissionState,
  KpiImpactPlane,
  KpiImpactPlaneView,
  KpiImpactRatingAvailability,
  KpiImpactServiceDay,
  KpiImpactServiceDelta,
  KpiImpactServiceRead,
  KpiImpactSnapshot,
  KpiImpactSources,
  KpiImpactState,
  KpiImpactTone,
  KpiImpactView,
} from './kpi-impact-format';

export {
  EXPERIMENT_COMPARE_CHART_KEYS,
  EXPERIMENT_COMPARE_TEXT,
  EXPERIMENT_COMPARE_UI_VERSION,
  emptyExperimentCompareView,
  formatExperimentCompareNumber,
  formatExperimentCompareShare,
  projectExperimentCompare,
} from './experiment-compare-format';
export type {
  ExperimentCompareBar,
  ExperimentCompareChart,
  ExperimentCompareChartGroup,
  ExperimentCompareChartKey,
  ExperimentCompareCoexistenceView,
  ExperimentCompareIsolatedView,
  ExperimentCompareMetricView,
  ExperimentCompareSummaryView,
  ExperimentCompareTable,
  ExperimentCompareUncertaintyView,
  ExperimentCompareView,
} from './experiment-compare-format';
export { createExperimentComparePanel } from './experiment-compare-panel';
export type {
  ExperimentComparePanel,
  ExperimentComparePanelAdapter,
  ExperimentComparePanelOptions,
  ExperimentComparePanelStats,
  ExperimentCompareRefreshStatus,
} from './experiment-compare-panel';
export { createChallengePanel } from './challenge-panel';
export type {
  ChallengePanel,
  ChallengePanelAdapter,
  ChallengePanelOptions,
  ChallengePanelRefreshStatus,
  ChallengePanelStats,
} from './challenge-panel';
export {
  CHALLENGE_PANEL_ACTION_LABELS,
  CHALLENGE_PANEL_ACTIONS,
  CHALLENGE_PANEL_COMPARISON_LABELS,
  CHALLENGE_PANEL_CONTROL_LABELS,
  CHALLENGE_PANEL_LIMITS,
  CHALLENGE_PANEL_SESSION_LABELS,
  CHALLENGE_PANEL_SNAPSHOT_VERSION,
  CHALLENGE_PANEL_STATUSES,
  CHALLENGE_PANEL_STATUS_LABELS,
  CHALLENGE_PANEL_TEXT,
  CHALLENGE_PANEL_VERSION,
  composeChallengePanelSnapshot,
  emptyChallengePanelView,
  parseChallengePanelSnapshot,
  projectChallengePanel,
} from './challenge-panel-format';
export type {
  ChallengePanelAction,
  ChallengePanelActionView,
  ChallengePanelActive,
  ChallengePanelActiveView,
  ChallengePanelComposeInput,
  ChallengePanelDailyPick,
  ChallengePanelDailyView,
  ChallengePanelOffer,
  ChallengePanelOfferView,
  ChallengePanelRecord,
  ChallengePanelRecordView,
  ChallengePanelResult,
  ChallengePanelResultStatus,
  ChallengePanelResultView,
  ChallengePanelSnapshot,
  ChallengePanelTemplateRow,
  ChallengePanelView,
} from './challenge-panel-format';

export {
  CHARACTER_HUD_INTERVAL_TICKS,
  CHARACTER_HUD_VERSION,
  createCharacterHud,
  type CharacterHud,
  type CharacterHudOptions,
} from './character-hud';
export {
  FPS_COUNTER_REFRESH_MS,
  FPS_COUNTER_VERSION,
  createFpsCounter,
  fpsColor,
  summarizeFpsWindow,
  type FpsCounter,
  type FpsWindowSummary,
} from './fps-counter';
