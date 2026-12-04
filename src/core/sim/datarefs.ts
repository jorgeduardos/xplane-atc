// DataRef catalogue for the default (Laminar) aircraft profile.
// Every entry was checked against Resources/plugins/DataRefs.txt of X-Plane
// 12.4.4-r2 (see DATAREFS.md). Units listed here are the RAW simulator units;
// conversion happens in core/telemetry/normalizer.ts.

export type DataRefValueType = 'float' | 'double' | 'int' | 'int_array' | 'float_array' | 'data';

export interface DataRefSpec {
  /** Raw key used inside RawFrame. */
  readonly key: RawKey;
  readonly name: string;
  /** Expected Web API value_type; verified at resolution time. */
  readonly valueType: DataRefValueType;
  /** Indices to subscribe for array datarefs. */
  readonly index?: readonly number[];
  /** Telemetry is invalid without this value. */
  readonly required: boolean;
  /** Raw unit, for documentation and the probe report. */
  readonly unit: string;
}

export const RAW_KEYS = [
  'lat',
  'lon',
  'elevationM',
  'aglM',
  'altIndicatedFt',
  'altPressureFt',
  'vsFpm',
  'headingTrue',
  'headingMag',
  'trackTrue',
  'magVar',
  'gsMps',
  'iasKt',
  'tasMps',
  'onGroundAny',
  'paused',
  'simSpeed',
  'zuluSec',
  'localDateDays',
  'groundSpeedMult',
  'pitch',
  'roll',
  'slip',
  'gearDeploy',
  'enginesRunning',
  'numEngines',
  'com1Khz',
  'com1StbyKhz',
  'com2Khz',
  'com2StbyKhz',
  'com1Power',
  'com2Power',
  'audioComSel',
  'nav1_10kHz',
  'nav2_10kHz',
  'xpdrCode',
  'xpdrMode',
  'baroInHg',
  'acfIcao',
  'acfTail',
  'acfUiName',
  'hsiSource',
  'gpsNavId',
  'gpsDistNm',
  'gpsBearingMag',
  'gpsHdefDots',
  'cdiDots',
  'gsDots',
  'obsMag',
  'apOn',
  'apLatMode',
  'apVertMode',
  'apAltDialFt',
  'apApprStatus',
  'apGsStatus',
  'windDirTrue',
  'windMps',
  'sfcWindDirTrue',
  'sfcWindKt',
  'visSm',
  'oatC',
  'qnhPa',
] as const;
export type RawKey = (typeof RAW_KEYS)[number];

const d = (
  key: RawKey,
  name: string,
  valueType: DataRefValueType,
  unit: string,
  required = false,
  index?: readonly number[],
): DataRefSpec =>
  index
    ? { key, name, valueType, unit, required, index }
    : { key, name, valueType, unit, required };

export const DEFAULT_DATAREFS: readonly DataRefSpec[] = [
  // Required
  d('lat', 'sim/flightmodel/position/latitude', 'double', 'deg', true),
  d('lon', 'sim/flightmodel/position/longitude', 'double', 'deg', true),
  d('elevationM', 'sim/flightmodel/position/elevation', 'double', 'm MSL', true),
  d('aglM', 'sim/flightmodel/position/y_agl', 'float', 'm', true),
  d('headingTrue', 'sim/flightmodel/position/psi', 'float', 'deg true', true),
  d('gsMps', 'sim/flightmodel/position/groundspeed', 'float', 'm/s', true),
  d('onGroundAny', 'sim/flightmodel/failures/onground_any', 'int', 'bool', true),
  d('paused', 'sim/time/paused', 'int', 'bool', true),
  d('simSpeed', 'sim/time/sim_speed', 'int', 'ratio', true),
  // Heartbeat: changes every frame while the sim runs (staleness detection).
  d('zuluSec', 'sim/time/zulu_time_sec', 'float', 's since midnight', true),

  // Strongly desired
  d('altIndicatedFt', 'sim/cockpit2/gauges/indicators/altitude_ft_pilot', 'float', 'ft'),
  d('altPressureFt', 'sim/flightmodel2/position/pressure_altitude', 'double', 'ft'),
  d('vsFpm', 'sim/flightmodel/position/vh_ind_fpm', 'float', 'fpm'),
  d('headingMag', 'sim/flightmodel/position/mag_psi', 'float', 'deg mag'),
  // Verified live: hpath is the true ground track (matches ground_track_true_pilot and local_vx/vz).
  d('trackTrue', 'sim/flightmodel/position/hpath', 'float', 'deg true'),
  // Verified live: NEGATIVE = east (−1.84 near KDWH, real ≈ 2°E); matches the sim's own
  // ground_track_mag_pilot − ground_track_true_pilot.
  d('magVar', 'sim/flightmodel/position/magnetic_variation', 'float', 'deg (negative = east)'),
  d('iasKt', 'sim/flightmodel/position/indicated_airspeed', 'float', 'kias'),
  d('tasMps', 'sim/flightmodel/position/true_airspeed', 'float', 'm/s'),
  d('localDateDays', 'sim/time/local_date_days', 'int', 'days'),
  d('groundSpeedMult', 'sim/time/ground_speed', 'int', 'ratio'),
  d('pitch', 'sim/flightmodel/position/theta', 'float', 'deg'),
  d('roll', 'sim/flightmodel/position/phi', 'float', 'deg'),
  d('slip', 'sim/flightmodel/position/beta', 'float', 'deg'),
  d('gearDeploy', 'sim/flightmodel2/gear/deploy_ratio', 'float_array', 'ratio', false, [0, 1, 2]),
  // Subscribe to the first 4 engines; the normalizer trims to acf_num_engines.
  d(
    'enginesRunning',
    'sim/flightmodel/engine/ENGN_running',
    'int_array',
    'bool',
    false,
    [0, 1, 2, 3],
  ),
  d('numEngines', 'sim/aircraft/engine/acf_num_engines', 'int', 'count'),
  d('com1Khz', 'sim/cockpit2/radios/actuators/com1_frequency_hz_833', 'int', 'kHz'),
  d('com1StbyKhz', 'sim/cockpit2/radios/actuators/com1_standby_frequency_hz_833', 'int', 'kHz'),
  d('com2Khz', 'sim/cockpit2/radios/actuators/com2_frequency_hz_833', 'int', 'kHz'),
  d('com2StbyKhz', 'sim/cockpit2/radios/actuators/com2_standby_frequency_hz_833', 'int', 'kHz'),
  d('com1Power', 'sim/cockpit2/radios/actuators/com1_power', 'int', 'bool'),
  d('com2Power', 'sim/cockpit2/radios/actuators/com2_power', 'int', 'bool'),
  d(
    'audioComSel',
    'sim/cockpit2/radios/actuators/audio_com_selection_man',
    'int',
    'enum 6=com1 7=com2',
  ),
  d('nav1_10kHz', 'sim/cockpit2/radios/actuators/nav1_frequency_hz', 'int', '10 kHz'),
  d('nav2_10kHz', 'sim/cockpit2/radios/actuators/nav2_frequency_hz', 'int', '10 kHz'),
  d('xpdrCode', 'sim/cockpit2/radios/actuators/transponder_code', 'int', 'octal digits'),
  d('xpdrMode', 'sim/cockpit2/radios/actuators/transponder_mode', 'int', 'enum 0..7'),
  d('baroInHg', 'sim/cockpit2/gauges/actuators/barometer_setting_in_hg_pilot', 'float', 'inHg'),
  d('acfIcao', 'sim/aircraft/view/acf_ICAO', 'data', 'string'),
  d('acfTail', 'sim/aircraft/view/acf_tailnum', 'data', 'string'),
  d('acfUiName', 'sim/aircraft/view/acf_ui_name', 'data', 'string'),

  // Navigation / autopilot (aircraft-dependent)
  d('hsiSource', 'sim/cockpit2/radios/actuators/HSI_source_select_pilot', 'int', 'enum'),
  d('gpsNavId', 'sim/cockpit2/radios/indicators/gps_nav_id', 'data', 'string'),
  d('gpsDistNm', 'sim/cockpit2/radios/indicators/gps_dme_distance_nm', 'float', 'nm'),
  d('gpsBearingMag', 'sim/cockpit2/radios/indicators/gps_bearing_deg_mag', 'float', 'deg mag'),
  d('gpsHdefDots', 'sim/cockpit2/radios/indicators/gps_hdef_dots_pilot', 'float', 'dots'),
  d('cdiDots', 'sim/cockpit2/radios/indicators/hsi_hdef_dots_pilot', 'float', 'dots'),
  d('gsDots', 'sim/cockpit2/radios/indicators/hsi_vdef_dots_pilot', 'float', 'dots'),
  d('obsMag', 'sim/cockpit2/radios/actuators/hsi_obs_deg_mag_pilot', 'float', 'deg mag'),
  d('apOn', 'sim/cockpit2/autopilot/autopilot_on', 'int', 'bool'),
  d('apLatMode', 'sim/cockpit2/autopilot/heading_mode', 'int', 'enum'),
  d('apVertMode', 'sim/cockpit2/autopilot/altitude_mode', 'int', 'enum'),
  d('apAltDialFt', 'sim/cockpit2/autopilot/altitude_dial_ft', 'float', 'ft'),
  d('apApprStatus', 'sim/cockpit2/autopilot/approach_status', 'int', '0/1/2'),
  d('apGsStatus', 'sim/cockpit2/autopilot/glideslope_status', 'int', '0/1/2'),

  // Environment. Verified live 2026-12-02: the wind_direction_degt/wind_speed_kts
  // arrays are altitude layers (index 0 = surface, 0 m MSL), NOT the wind at the
  // aircraft. wind_now_* is the effective wind at the aircraft and matched the
  // wind triangle computed from TAS/GS/heading/track.
  d('windDirTrue', 'sim/weather/aircraft/wind_now_direction_degt', 'float', 'deg true'),
  d('windMps', 'sim/weather/aircraft/wind_now_speed_msc', 'float', 'm/s'),
  // Surface wind: layer 0 of the altitude-layer arrays (0 m MSL, verified live
  // 2026-12-02: 122°/14 kt surface vs 170°/23 kt at the aircraft). Used for
  // tower wind when no verified METAR applies (D-022).
  d(
    'sfcWindDirTrue',
    'sim/weather/aircraft/wind_direction_degt',
    'float_array',
    'deg true',
    false,
    [0],
  ),
  d('sfcWindKt', 'sim/weather/aircraft/wind_speed_kts', 'float_array', 'kt', false, [0]),
  d('visSm', 'sim/weather/aircraft/visibility_reported_sm', 'float', 'sm'),
  d('oatC', 'sim/weather/aircraft/temperature_ambient_deg_c', 'float', 'degC'),
  d('qnhPa', 'sim/weather/aircraft/qnh_pas', 'float', 'Pa'),
];

/** Commands we subscribe to (press/release), never activate. */
// intercom_ptt is the recommended binding; contact_atc_ptt also opens X-Plane's
// built-in ATC (verified live, DECISIONS D-016) but is kept so existing bindings work.
export const PTT_COMMANDS = [
  'sim/operation/intercom_ptt',
  'sim/operation/contact_atc_ptt',
] as const;
