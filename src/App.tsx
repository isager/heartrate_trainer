/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Header } from './components/Header';
import { CockpitHUD } from './components/CockpitHUD';
import { DeviceManager } from './components/DeviceManager';
import { WorkoutSelector } from './components/WorkoutSelector';
import { RideHistory } from './components/RideHistory';
import { WorkoutSummaryModal } from './components/WorkoutSummaryModal';
import { SettingsModal } from './components/SettingsModal';
import { SpindownModal } from './components/SpindownModal';
import { OfflineIndicator } from './components/OfflineIndicator';
import {
  HeartRateData,
  TrainerData,
  DeviceConnection,
  ControllerSettings,
  ControllerDecision,
  TelemetrySample,
  WorkoutPreset,
  WorkoutSessionSummary,
} from './types/workout';
import { calculateHeartRateZones, getZoneForHeartRate, getDefaultWorkoutPresets } from './utils/zones';
import { bluetoothService, getWebBluetoothSupport, formatBluetoothError } from './services/bluetooth';
import { simulator } from './services/simulator';
import { hrController } from './services/controller';
import { soundService } from './services/audio';
import { saveWorkoutSession, getSavedWorkoutSessions, deleteWorkoutSession } from './services/storage';
import { resistancePercentToTargetWatts, targetWattsToResistancePercent } from './utils/powerMapping';

const INITIAL_SETTINGS: ControllerSettings = {
  maxHr: 185,
  restingHr: 60,
  deadbandBpm: 2,
  stepIntervalSec: 6,
  responsiveness: 'balanced',
  minResistance: 12,
  maxResistance: 60,
  emergencyMaxHrCutoff: 182,
  targetHr: 135,
  useErgMode: true,
  fecControlMode: 'erg',
  ftpWatts: 240,
  riderWeightKg: 72,
  powerCalibrationFactor: 1.0,
  speedCalibrationFactor: 1.0,
};

export default function App() {
  const [activeTab, setActiveTab] = useState<'cockpit' | 'workouts' | 'devices' | 'history'>('cockpit');
  const [controllerSettings, setControllerSettings] = useState<ControllerSettings>(() => {
    try {
      const saved = localStorage.getItem('vortexhr_settings');
      if (!saved) return INITIAL_SETTINGS;
      const parsed = JSON.parse(saved) as Partial<ControllerSettings>;
      const merged: ControllerSettings = {
        ...INITIAL_SETTINGS,
        ...parsed,
        fecControlMode: parsed.fecControlMode ?? (parsed.useErgMode ? 'erg' : 'simulation'),
      };
      return merged;
    } catch {
      return INITIAL_SETTINGS;
    }
  });

  // Device connections
  const [isSimulated, setIsSimulated] = useState<boolean>(true); // start in simulator for immediate interactive experience
  const [hrDevice, setHrDevice] = useState<DeviceConnection>({
    status: 'connected',
    name: 'Virtual Cardiac Sensor',
    batteryLevel: 98,
    error: null,
    isSimulated: true,
  });
  const [secondaryHrDevice, setSecondaryHrDevice] = useState<DeviceConnection>({
    status: 'disconnected',
    name: null,
    batteryLevel: null,
    error: null,
    isSimulated: false,
  });
  const [trainerDevice, setTrainerDevice] = useState<DeviceConnection>({
    status: 'connected',
    name: 'Virtual Tacx Vortex T2180',
    batteryLevel: null,
    error: null,
    isSimulated: true,
  });

  // Live Telemetry
  const [currentHr, setCurrentHr] = useState<HeartRateData | null>({
    bpm: 128,
    timestamp: Date.now(),
    contactDetected: true,
  });
  const [currentSecondaryHr, setCurrentSecondaryHr] = useState<HeartRateData | null>(null);
  const [currentTrainer, setCurrentTrainer] = useState<TrainerData | null>({
    resistancePercent: 20,
    targetPowerWatts: resistancePercentToTargetWatts(20, INITIAL_SETTINGS.ftpWatts),
    cadenceRpm: 88,
    speedKmh: 21.5,
    powerWatts: resistancePercentToTargetWatts(20, INITIAL_SETTINGS.ftpWatts),
    rawSpeedKmh: 21.5,
    rawPowerWatts: resistancePercentToTargetWatts(20, INITIAL_SETTINGS.ftpWatts),
    timestamp: Date.now(),
  });
  const [lastDecision, setLastDecision] = useState<ControllerDecision | null>(null);
  const [samples, setSamples] = useState<TelemetrySample[]>([]);

  // Sound & UI state
  const [soundEnabled, setSoundEnabled] = useState<boolean>(true);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState<boolean>(false);
  const [spindownModalOpen, setSpindownModalOpen] = useState<boolean>(false);
  const [summaryModalOpen, setSummaryModalOpen] = useState<boolean>(false);
  const [activeSessionSummary, setActiveSessionSummary] = useState<WorkoutSessionSummary | null>(null);
  const [savedSessions, setSavedSessions] = useState<WorkoutSessionSummary[]>([]);

  // Derived Zones & Presets
  const zones = calculateHeartRateZones(controllerSettings.maxHr, controllerSettings.restingHr);
  const currentZone = getZoneForHeartRate(currentHr?.bpm || 0, zones);
  const presets = getDefaultWorkoutPresets(controllerSettings.maxHr);

  // Workout execution state
  const [isWorkoutActive, setIsWorkoutActive] = useState<boolean>(false);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [workoutElapsedTimeSec, setWorkoutElapsedTimeSec] = useState<number>(0);
  const [currentPreset, setCurrentPreset] = useState<WorkoutPreset>(presets[0]);
  const [currentIntervalIndex, setCurrentIntervalIndex] = useState<number>(0);
  const [intervalRemainingSec, setIntervalRemainingSec] = useState<number>(presets[0].intervals[0].durationSec);
  const [timeInZonesSec, setTimeInZonesSec] = useState<Record<number, number>>({
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    5: 0,
  });

  // Simulator tweaking state
  const [simulatedEffort, setSimulatedEffort] = useState<number>(0);
  const [simulatedCadence, setSimulatedCadence] = useState<number>(88);

  // References for tick loops (prevent interval resets)
  const settingsRef = useRef(controllerSettings);
  settingsRef.current = controllerSettings;
  const isWorkoutActiveRef = useRef(isWorkoutActive);
  isWorkoutActiveRef.current = isWorkoutActive;
  const isPausedRef = useRef(isPaused);
  isPausedRef.current = isPaused;
  const currentPresetRef = useRef<WorkoutPreset>(presets[0]);
  currentPresetRef.current = currentPreset;
  const currentIntervalIndexRef = useRef(currentIntervalIndex);
  currentIntervalIndexRef.current = currentIntervalIndex;

  const currentHrRef = useRef(currentHr);
  currentHrRef.current = currentHr;
  const currentSecondaryHrRef = useRef(currentSecondaryHr);
  currentSecondaryHrRef.current = currentSecondaryHr;
  const secondaryHrDeviceRef = useRef(secondaryHrDevice);
  secondaryHrDeviceRef.current = secondaryHrDevice;
  const currentTrainerRef = useRef(currentTrainer);
  currentTrainerRef.current = currentTrainer;
  const zonesRef = useRef(zones);
  zonesRef.current = zones;
  const samplesRef = useRef<TelemetrySample[]>(samples);
  samplesRef.current = samples;
  const workoutElapsedTimeSecRef = useRef<number>(workoutElapsedTimeSec);
  workoutElapsedTimeSecRef.current = workoutElapsedTimeSec;
  const timeInZonesSecRef = useRef<Record<number, number>>(timeInZonesSec);
  timeInZonesSecRef.current = timeInZonesSec;
  const intervalRemainingSecRef = useRef<number>(intervalRemainingSec);
  intervalRemainingSecRef.current = intervalRemainingSec;
  const activeWorkoutSamplesRef = useRef<TelemetrySample[]>([]);

  // Load saved sessions on mount
  useEffect(() => {
    setSavedSessions(getSavedWorkoutSessions());
  }, []);

  // Keep BLE trainer service and simulator synced with rider config and FE-C protocol mode
  useEffect(() => {
    const mode = controllerSettings.fecControlMode ?? (controllerSettings.useErgMode ? 'erg' : 'simulation');
    bluetoothService.setRiderConfig(
      controllerSettings.riderWeightKg,
      controllerSettings.ftpWatts,
      controllerSettings.wheelCircumferenceMm
    );
    bluetoothService.setFecControlMode(mode);
    simulator.setControlConfig(mode, controllerSettings.ftpWatts);
  }, [
    controllerSettings.fecControlMode,
    controllerSettings.useErgMode,
    controllerSettings.riderWeightKg,
    controllerSettings.ftpWatts,
    controllerSettings.wheelCircumferenceMm,
  ]);

  // Save settings on change
  const handleUpdateSettings = (newSettings: Partial<ControllerSettings>) => {
    const prevSettings = settingsRef.current;
    const prevMode = prevSettings.fecControlMode ?? (prevSettings.useErgMode ? 'erg' : 'simulation');
    const updated: ControllerSettings = { ...prevSettings, ...newSettings };
    if (newSettings.fecControlMode !== undefined) {
      updated.useErgMode = newSettings.fecControlMode === 'erg';
    } else if (newSettings.useErgMode !== undefined) {
      updated.fecControlMode = newSettings.useErgMode
        ? 'erg'
        : prevSettings.fecControlMode === 'erg'
        ? 'simulation'
        : prevSettings.fecControlMode ?? 'simulation';
    }
    const nextMode = updated.fecControlMode ?? (updated.useErgMode ? 'erg' : 'simulation');

    // Seamlessly match current wattage when switching into ERG mid-ride to avoid a sudden torque jump
    if (prevMode !== 'erg' && nextMode === 'erg') {
      const liveWatts = currentTrainerRef.current?.powerWatts ?? 0;
      if (liveWatts >= 50) {
        const matchedLevel = Math.max(
          updated.minResistance,
          Math.min(updated.maxResistance, targetWattsToResistancePercent(liveWatts, updated.ftpWatts))
        );
        hrController.setResistance(matchedLevel);
        if (isSimulated) {
          simulator.setResistancePercent(matchedLevel);
        } else if (bluetoothService.isTrainerConnected()) {
          void bluetoothService.setResistancePercent(matchedLevel);
        }
        const targetWatts = resistancePercentToTargetWatts(matchedLevel, updated.ftpWatts);
        setCurrentTrainer(curr =>
          curr ? { ...curr, resistancePercent: matchedLevel, targetPowerWatts: targetWatts } : curr
        );
      }
    }

    setControllerSettings(updated);
    try {
      localStorage.setItem('vortexhr_settings', JSON.stringify(updated));
    } catch (err) {
      console.error(err);
    }
    if (updated.powerCalibrationFactor !== undefined) {
      simulator.setPowerScaleFactor(updated.powerCalibrationFactor);
    }
    if (updated.speedCalibrationFactor !== undefined) {
      simulator.setSpeedScaleFactor(updated.speedCalibrationFactor);
    }
    if (updated.wheelCircumferenceMm !== undefined) {
      bluetoothService.setWheelCircumferenceMm(updated.wheelCircumferenceMm);
    }
    simulator.setControlConfig(nextMode, updated.ftpWatts);
  };

  // Heart Rate telemetry ingestion & Closed-Loop Controller
  const handleHeartRateReceived = useCallback((data: HeartRateData) => {
    setCurrentHr(data);

    // Run closed loop controller (avoid increasing resistance while trainer crank/wheel is stationary)
    const trainerSnapshot = currentTrainerRef.current;
    const isPedaling =
      isSimulated ||
      !trainerSnapshot ||
      trainerSnapshot.powerWatts > 0 ||
      trainerSnapshot.cadenceRpm > 0 ||
      trainerSnapshot.speedKmh >= 3;
    const decision = hrController.evaluate(data.bpm, settingsRef.current, false, isPedaling);
    if (decision) {
      setLastDecision(decision);

      // Play sound cue if increased/decreased or emergency
      if (decision.action === 'emergency_cutback') {
        soundService.playEmergencyAlarm();
      } else if (decision.action === 'increase' || decision.action === 'decrease') {
        soundService.playResistanceChanged(decision.action === 'increase');
      }

      // Send resistance to trainer or simulator
      if (isSimulated) {
        simulator.setResistancePercent(decision.newResistance);
      } else {
        bluetoothService.setResistancePercent(decision.newResistance);
        const mode =
          settingsRef.current.fecControlMode ?? (settingsRef.current.useErgMode ? 'erg' : 'simulation');
        const nextTargetWatts =
          mode === 'erg'
            ? resistancePercentToTargetWatts(decision.newResistance, settingsRef.current.ftpWatts)
            : undefined;
        setCurrentTrainer(prev =>
          prev
            ? {
                ...prev,
                resistancePercent: decision.newResistance,
                ...(nextTargetWatts !== undefined ? { targetPowerWatts: nextTargetWatts } : {}),
              }
            : prev
        );
      }
    }
  }, [isSimulated]);

  // Comparison Heart Rate telemetry ingestion (observe & log only — does NOT drive trainer resistance)
  const handleSecondaryHeartRateReceived = useCallback((data: HeartRateData) => {
    setCurrentSecondaryHr(data);
  }, []);

  // Trainer telemetry ingestion
  const handleTrainerReceived = useCallback((data: Partial<TrainerData>) => {
    setCurrentTrainer(prev => {
      const pFactor = settingsRef.current.powerCalibrationFactor || 1.0;
      const sFactor = settingsRef.current.speedCalibrationFactor || 1.0;

      const rawPower = data.rawPowerWatts ?? data.powerWatts ?? prev?.rawPowerWatts ?? 135;
      const scaledPower = !isSimulated && data.powerWatts !== undefined
        ? Math.round(rawPower * pFactor)
        : (data.powerWatts ?? prev?.powerWatts ?? 135);

      const rawSpeed = data.rawSpeedKmh ?? data.speedKmh ?? prev?.rawSpeedKmh ?? 19.0;
      const scaledSpeed = !isSimulated && data.speedKmh !== undefined
        ? Math.round((rawSpeed * sFactor) * 10) / 10
        : (data.speedKmh ?? prev?.speedKmh ?? 19.0);

      const merged: TrainerData = {
        resistancePercent: data.resistancePercent ?? prev?.resistancePercent ?? 20,
        targetPowerWatts: data.targetPowerWatts ?? prev?.targetPowerWatts ?? 135,
        cadenceRpm: data.cadenceRpm ?? prev?.cadenceRpm ?? 88,
        speedKmh: scaledSpeed,
        powerWatts: scaledPower,
        rawSpeedKmh: rawSpeed,
        rawPowerWatts: rawPower,
        trainerFlagsHex: data.trainerFlagsHex ?? prev?.trainerFlagsHex,
        controlAckLabel: data.controlAckLabel ?? prev?.controlAckLabel,
        timestamp: data.timestamp ?? Date.now(),
      };
      return merged;
    });
  }, [isSimulated]);

  // Simulator Start/Stop
  useEffect(() => {
    if (isSimulated) {
      simulator.setPowerScaleFactor(controllerSettings.powerCalibrationFactor || 1.0);
      simulator.setSpeedScaleFactor(controllerSettings.speedCalibrationFactor || 1.0);
      simulator.start(handleHeartRateReceived, (trainerData) => {
        handleTrainerReceived(trainerData);
      });
      setHrDevice({
        status: 'connected',
        name: 'Virtual Cardiac Sensor',
        batteryLevel: 98,
        error: null,
        isSimulated: true,
      });
      setTrainerDevice({
        status: 'connected',
        name: 'Virtual Tacx Vortex T2180',
        batteryLevel: null,
        error: null,
        isSimulated: true,
      });
    } else {
      simulator.stop();
      if (hrDevice.isSimulated) {
        setHrDevice({ status: 'disconnected', name: null, batteryLevel: null, error: null, isSimulated: false });
        setCurrentHr(null);
      }
      if (trainerDevice.isSimulated) {
        setTrainerDevice({ status: 'disconnected', name: null, batteryLevel: null, error: null, isSimulated: false });
        setCurrentTrainer(null);
        hrController.setResistance(20);
        hrController.reset();
      }
    }

    return () => {
      simulator.stop();
    };
  }, [isSimulated, handleHeartRateReceived, handleTrainerReceived]);

  // Keep refs to latest callbacks so the 1 Hz loop never closes over stale state
  const handleUpdateSettingsRef = useRef(handleUpdateSettings);
  handleUpdateSettingsRef.current = handleUpdateSettings;
  const handleFinishWorkoutRef = useRef<() => void>(() => {});

  // Telemetry Recorder & Workout Interval Loop (1 Hz)
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      const currentBpm = currentHrRef.current?.bpm || 0;
      const secHrSnap = currentSecondaryHrRef.current;
      const currentSecondaryBpm =
        secHrSnap && secHrSnap.bpm > 0 && now - secHrSnap.timestamp <= 5000
          ? secHrSnap.bpm
          : undefined;
      const currentRes = currentTrainerRef.current?.resistancePercent ?? hrController.getResistance();
      const currentWatts = currentTrainerRef.current?.powerWatts || 0;
      const currentCad = currentTrainerRef.current?.cadenceRpm || 0;
      const currentSpd = currentTrainerRef.current?.speedKmh || 0;

      // 1. Record sample (keep ref updated synchronously in case workout finishes on this tick)
      const prevSamples = samplesRef.current;
      const lastElapsed = prevSamples.length > 0 ? prevSamples[prevSamples.length - 1].elapsedSec : 0;
      const sample: TelemetrySample = {
        timestamp: now,
        elapsedSec: lastElapsed + 1,
        hr: currentBpm,
        ...(currentSecondaryBpm !== undefined ? { secondaryHr: currentSecondaryBpm } : {}),
        targetHr: settingsRef.current.targetHr,
        resistancePercent: currentRes,
        powerWatts: currentWatts,
        cadenceRpm: currentCad,
        speedKmh: currentSpd,
        intervalIndex: currentIntervalIndexRef.current,
      };
      const maxSamples = isWorkoutActiveRef.current ? 14400 : 300;
      const nextSamples = [...prevSamples, sample].slice(-maxSamples);
      samplesRef.current = nextSamples;
      if (isWorkoutActiveRef.current) {
        activeWorkoutSamplesRef.current = nextSamples;
      }
      setSamples(nextSamples);

      // 2. If workout is actively running
      if (isWorkoutActiveRef.current && !isPausedRef.current) {
        const nextWorkoutElapsed = workoutElapsedTimeSecRef.current + 1;
        workoutElapsedTimeSecRef.current = nextWorkoutElapsed;
        setWorkoutElapsedTimeSec(nextWorkoutElapsed);

        // Record time in zones
        if (currentBpm > 0 && zonesRef.current.length > 0) {
          const z = getZoneForHeartRate(currentBpm, zonesRef.current);
          const nextZones = {
            ...timeInZonesSecRef.current,
            [z.zone]: (timeInZonesSecRef.current[z.zone] || 0) + 1,
          };
          timeInZonesSecRef.current = nextZones;
          setTimeInZonesSec(nextZones);
        }

        // Interval countdown progression (computed outside React state updaters to avoid side-effects/stale closures)
        const preset = currentPresetRef.current;
        if (preset && preset.intervals.length > 0) {
          const nextRem = intervalRemainingSecRef.current - 1;

          // Countdown audio cues at 3, 2, 1
          if (nextRem === 3 || nextRem === 2 || nextRem === 1) {
            soundService.playCountdownBeep(false);
          }

          if (nextRem <= 0) {
            const nextIdx = currentIntervalIndexRef.current + 1;
            if (nextIdx < preset.intervals.length) {
              setCurrentIntervalIndex(nextIdx);
              currentIntervalIndexRef.current = nextIdx;
              const nextInt = preset.intervals[nextIdx];
              intervalRemainingSecRef.current = nextInt.durationSec;
              setIntervalRemainingSec(nextInt.durationSec);
              soundService.playCountdownBeep(true); // high chime

              // Auto update target HR for the new interval
              handleUpdateSettingsRef.current({ targetHr: nextInt.targetHr });
            } else {
              intervalRemainingSecRef.current = 0;
              setIntervalRemainingSec(0);
              handleFinishWorkoutRef.current();
            }
          } else {
            intervalRemainingSecRef.current = nextRem;
            setIntervalRemainingSec(nextRem);
          }
        }
      }
    }, 1000);

    return () => clearInterval(timer);
  }, []);

  // Connect Real Bluetooth Heart Rate Monitor
  const handleConnectHr = async () => {
    setIsSimulated(false);
    setCurrentHr(null);
    setHrDevice(prev => ({ ...prev, status: 'connecting', error: null, isSimulated: false }));
    try {
      const name = await bluetoothService.connectHeartRate(
        handleHeartRateReceived,
        () => {
          setHrDevice({ status: 'disconnected', name: null, batteryLevel: null, error: null, isSimulated: false });
          setCurrentHr(null);
        }
      );
      setHrDevice({ status: 'connected', name, batteryLevel: 95, error: null, isSimulated: false });
    } catch (err: unknown) {
      const msg = formatBluetoothError(err);
      setHrDevice({ status: 'error', name: null, batteryLevel: null, error: msg, isSimulated: false });
    }
  };

  // Connect Optional Comparison Heart Rate Monitor (observe-only alongside Primary)
  const handleConnectSecondaryHr = async () => {
    setCurrentSecondaryHr(null);
    setSecondaryHrDevice(prev => ({ ...prev, status: 'connecting', error: null, isSimulated: false }));
    try {
      const name = await bluetoothService.connectSecondaryHeartRate(
        handleSecondaryHeartRateReceived,
        () => {
          setSecondaryHrDevice({ status: 'disconnected', name: null, batteryLevel: null, error: null, isSimulated: false });
          setCurrentSecondaryHr(null);
        }
      );
      setSecondaryHrDevice({ status: 'connected', name, batteryLevel: null, error: null, isSimulated: false });
    } catch (err: unknown) {
      const msg = formatBluetoothError(err);
      setSecondaryHrDevice({ status: 'error', name: null, batteryLevel: null, error: msg, isSimulated: false });
    }
  };

  // Connect Real Tacx Smart Trainer
  const handleConnectTrainer = async () => {
    setIsSimulated(false);
    setTrainerDevice(prev => ({ ...prev, status: 'connecting', error: null, isSimulated: false }));
    const mode = controllerSettings.fecControlMode ?? (controllerSettings.useErgMode ? 'erg' : 'simulation');
    bluetoothService.setRiderConfig(
      controllerSettings.riderWeightKg,
      controllerSettings.ftpWatts,
      controllerSettings.wheelCircumferenceMm
    );
    bluetoothService.setFecControlMode(mode);
    hrController.setResistance(20);
    hrController.reset();
    setCurrentTrainer({
      resistancePercent: 20,
      targetPowerWatts: 0,
      cadenceRpm: 0,
      speedKmh: 0,
      powerWatts: 0,
      rawSpeedKmh: 0,
      rawPowerWatts: 0,
      timestamp: Date.now(),
    });
    try {
      const name = await bluetoothService.connectTrainer(
        handleTrainerReceived,
        () => {
          setTrainerDevice({ status: 'disconnected', name: null, batteryLevel: null, error: null, isSimulated: false });
        }
      );
      setTrainerDevice({ status: 'connected', name, batteryLevel: null, error: null, isSimulated: false });
      void bluetoothService.setResistancePercent(20);
    } catch (err: unknown) {
      const msg = formatBluetoothError(err);
      setTrainerDevice({ status: 'error', name: null, batteryLevel: null, error: msg, isSimulated: false });
    }
  };

  const handleConnectBoth = async () => {
    await handleConnectTrainer();
    await handleConnectHr();
  };

  const handleDisconnectHr = () => {
    bluetoothService.disconnectHeartRate();
    setHrDevice({ status: 'disconnected', name: null, batteryLevel: null, error: null, isSimulated: false });
    setCurrentHr(null);
  };

  const handleDisconnectSecondaryHr = () => {
    bluetoothService.disconnectSecondaryHeartRate();
    setSecondaryHrDevice({ status: 'disconnected', name: null, batteryLevel: null, error: null, isSimulated: false });
    setCurrentSecondaryHr(null);
  };

  const handleSwapHeartRateSensors = () => {
    if (isSimulated || !bluetoothService.swapHeartRateDevices()) return;
    const prevPrimaryDev = hrDevice;
    const prevSecondaryDev = secondaryHrDevice;
    const prevPrimaryVal = currentHr;
    const prevSecondaryVal = currentSecondaryHr;
    setHrDevice(prevSecondaryDev);
    setSecondaryHrDevice(prevPrimaryDev);
    setCurrentHr(prevSecondaryVal);
    setCurrentSecondaryHr(prevPrimaryVal);
  };

  const handleDisconnectTrainer = () => {
    bluetoothService.disconnectTrainer();
    setTrainerDevice({ status: 'disconnected', name: null, batteryLevel: null, error: null, isSimulated: false });
  };

  // Toggle Simulator
  const handleToggleSimulator = () => {
    if (isSimulated) {
      setIsSimulated(false);
      setCurrentHr(null);
      setCurrentTrainer(null);
      hrController.setResistance(20);
      hrController.reset();
      bluetoothService.disconnectAll();
    } else {
      setIsSimulated(true);
    }
  };

  // Manual Resistance Nudge (+1%, -1%, +5%, -5%)
  const handleManualResistanceNudge = (deltaPercent: number) => {
    const current = currentTrainer?.resistancePercent ?? hrController.getResistance();
    const clamped = Math.max(0, Math.min(95, current + deltaPercent));
    hrController.setResistance(clamped);

    const decision: ControllerDecision = {
      timestamp: Date.now(),
      action: 'manual',
      previousResistance: current,
      newResistance: clamped,
      deltaPercent,
      currentHr: currentHr?.bpm || 0,
      targetHr: controllerSettings.targetHr,
      error: controllerSettings.targetHr - (currentHr?.bpm || 0),
      reason: `Manual rider override: Adjusted resistance by ${deltaPercent > 0 ? `+${deltaPercent}` : deltaPercent}% to ${clamped}%.`,
    };
    setLastDecision(decision);

    if (isSimulated) {
      simulator.setResistancePercent(clamped);
    } else {
      bluetoothService.setResistancePercent(clamped);
      setCurrentTrainer(prev => prev ? { ...prev, resistancePercent: clamped } : prev);
    }
    soundService.playResistanceChanged(deltaPercent > 0);
  };

  // Workout Controls
  const handleStartWorkout = (preset?: WorkoutPreset) => {
    const targetPreset = preset || currentPreset || presets[0];
    const initialZones = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    setCurrentPreset(targetPreset);
    currentPresetRef.current = targetPreset;
    setCurrentIntervalIndex(0);
    currentIntervalIndexRef.current = 0;
    setIntervalRemainingSec(targetPreset.intervals[0].durationSec);
    intervalRemainingSecRef.current = targetPreset.intervals[0].durationSec;
    setIsWorkoutActive(true);
    isWorkoutActiveRef.current = true;
    setIsPaused(false);
    isPausedRef.current = false;
    setWorkoutElapsedTimeSec(0);
    workoutElapsedTimeSecRef.current = 0;
    setTimeInZonesSec(initialZones);
    timeInZonesSecRef.current = initialZones;
    setSamples([]);
    samplesRef.current = [];
    activeWorkoutSamplesRef.current = [];

    // Reset controller lag history and start warmup from a gentle baseline
    const startRes = Math.max(
      controllerSettings.minResistance,
      Math.min(25, controllerSettings.maxResistance)
    );
    hrController.reset(true);
    hrController.setResistance(startRes);
    if (isSimulated) {
      simulator.setResistancePercent(startRes);
    } else if (bluetoothService.isTrainerConnected()) {
      void bluetoothService.setResistancePercent(startRes);
    }

    // If neither real trainer is connected nor simulator is active, turn on simulator
    if (!bluetoothService.isTrainerConnected() && !isSimulated) {
      setIsSimulated(true);
    }

    // Set target HR to first interval
    handleUpdateSettings({ targetHr: targetPreset.intervals[0].targetHr });
    setActiveTab('cockpit');
    soundService.playCountdownBeep(true);
  };

  const handlePauseWorkout = () => {
    setIsPaused(true);
    isPausedRef.current = true;
  };

  const handleResumeWorkout = () => {
    setIsPaused(false);
    isPausedRef.current = false;
    soundService.playCountdownBeep(true);
  };

  const handleFinishWorkout = () => {
    if (!isWorkoutActiveRef.current && activeWorkoutSamplesRef.current.length === 0) {
      return;
    }
    setIsWorkoutActive(false);
    isWorkoutActiveRef.current = false;
    setIsPaused(false);
    isPausedRef.current = false;

    // Read from dedicated activeWorkoutSamplesRef (with samplesRef fallback) so completion always has full ride samples
    const recordedSamples =
      activeWorkoutSamplesRef.current.length >= samplesRef.current.length
        ? [...activeWorkoutSamplesRef.current]
        : [...samplesRef.current];
    activeWorkoutSamplesRef.current = [];
    const elapsedSec = workoutElapsedTimeSecRef.current;
    const zonesBreakdown = { ...timeInZonesSecRef.current };
    const activePreset = currentPresetRef.current;

    const validHrSamples = recordedSamples.filter(s => s.hr > 40);
    const activePowerSamples = recordedSamples.filter(s => s.powerWatts > 0);
    const activeCadenceSamples = recordedSamples.filter(s => s.cadenceRpm > 0);
    const speedSamples = recordedSamples.filter(s => s.speedKmh > 0);

    const avgHr = validHrSamples.length > 0
      ? Math.round(validHrSamples.reduce((a, b) => a + b.hr, 0) / validHrSamples.length)
      : 0;
    const maxHr = validHrSamples.length > 0 ? Math.max(...validHrSamples.map(s => s.hr)) : 0;
    const avgPower = activePowerSamples.length > 0
      ? Math.round(activePowerSamples.reduce((a, b) => a + b.powerWatts, 0) / activePowerSamples.length)
      : 0;
    const maxPower = recordedSamples.length > 0 ? Math.max(...recordedSamples.map(s => s.powerWatts)) : 0;
    const avgCadence = activeCadenceSamples.length > 0
      ? Math.round(activeCadenceSamples.reduce((a, b) => a + b.cadenceRpm, 0) / activeCadenceSamples.length)
      : 0;

    // Estimate distance accurately from speed samples (sum of km/h / 3600 per 1s tick)
    const distanceKm = recordedSamples.length > 0
      ? Math.round((recordedSamples.reduce((a, b) => a + b.speedKmh, 0) / 3600) * 100) / 100
      : Math.round(((speedSamples.length > 0 ? speedSamples.reduce((a, b) => a + b.speedKmh, 0) / speedSamples.length : 0) * (elapsedSec / 3600)) * 100) / 100;
    // Estimate calories (Watts * seconds * 4 / 1000 accounts for ~24% human mechanical efficiency)
    const estimatedCalories = Math.round((avgPower * elapsedSec * 4) / 1000);

    const hasSecondaryHr = recordedSamples.some(s => typeof s.secondaryHr === 'number' && s.secondaryHr > 0);
    const summary: WorkoutSessionSummary = {
      id: `ride_${Date.now()}`,
      workoutName: activePreset?.title || 'Target Heart Rate Hold',
      date: new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
      startTime: Date.now() - (elapsedSec * 1000),
      durationSec: elapsedSec || recordedSamples.length || 60,
      avgHr,
      maxHr,
      ...(hasSecondaryHr && secondaryHrDeviceRef.current.name ? { secondaryHrName: secondaryHrDeviceRef.current.name } : {}),
      avgPower,
      maxPower,
      avgCadence,
      distanceKm,
      estimatedCalories,
      timeInZonesSec: zonesBreakdown,
      samples: recordedSamples,
    };

    saveWorkoutSession(summary);
    setSavedSessions(getSavedWorkoutSessions());
    setActiveSessionSummary(summary);
    setSummaryModalOpen(true);
  };
  handleFinishWorkoutRef.current = handleFinishWorkout;

  // Fullscreen toggle
  const handleToggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
      setIsFullscreen(true);
    } else {
      document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
    }
  };

  const currentInterval = currentPreset ? currentPreset.intervals[currentIntervalIndex] || null : null;
  const nextInterval = currentPreset && currentIntervalIndex + 1 < currentPreset.intervals.length
    ? currentPreset.intervals[currentIntervalIndex + 1]
    : null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans">
      {/* Top Bar Contract compliant Header */}
      <Header
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        hrDevice={hrDevice}
        trainerDevice={trainerDevice}
        isSimulated={isSimulated}
        onToggleSimulator={handleToggleSimulator}
        soundEnabled={soundEnabled}
        onToggleSound={() => {
          const next = !soundEnabled;
          setSoundEnabled(next);
          soundService.setEnabled(next);
        }}
        isFullscreen={isFullscreen}
        onToggleFullscreen={handleToggleFullscreen}
        onOpenSettings={() => setSettingsModalOpen(true)}
      />

      {/* Main Container */}
      <main className="flex-1 max-w-7xl w-full mx-auto p-3 sm:p-6 pb-24 md:pb-8">
        {activeTab === 'cockpit' && (
          <CockpitHUD
            heartRate={currentHr}
            secondaryHeartRate={currentSecondaryHr}
            secondaryHrName={secondaryHrDevice.name}
            trainer={currentTrainer}
            currentZone={currentZone}
            zones={zones}
            controllerSettings={controllerSettings}
            onUpdateSettings={handleUpdateSettings}
            lastDecision={lastDecision}
            onManualResistanceNudge={handleManualResistanceNudge}
            isWorkoutActive={isWorkoutActive}
            isPaused={isPaused}
            onStartWorkout={() => handleStartWorkout()}
            onPauseWorkout={handlePauseWorkout}
            onResumeWorkout={handleResumeWorkout}
            onStopWorkout={handleFinishWorkout}
            workoutElapsedTimeSec={workoutElapsedTimeSec}
            currentInterval={currentInterval}
            currentIntervalIndex={currentIntervalIndex}
            totalIntervals={currentPreset?.intervals.length || 1}
            intervalRemainingSec={intervalRemainingSec}
            nextInterval={nextInterval}
            samples={samples}
            isSimulated={isSimulated}
            onSimulateSprint={() => simulator.triggerSprintExertion()}
            simulatedEffort={simulatedEffort}
            onChangeSimulatedEffort={(eff) => {
              setSimulatedEffort(eff);
              simulator.setUserEffortBias(eff);
            }}
            simulatedCadence={simulatedCadence}
            onChangeSimulatedCadence={(cad) => {
              setSimulatedCadence(cad);
              simulator.setCadence(cad);
            }}
          />
        )}

        {activeTab === 'workouts' && (
          <WorkoutSelector
            presets={presets}
            selectedPresetId={currentPreset?.id || presets[0].id}
            onSelectPreset={(p) => setCurrentPreset(p)}
            onStartWorkout={(p) => handleStartWorkout(p)}
            zones={zones}
            maxHr={controllerSettings.maxHr}
          />
        )}

        {activeTab === 'devices' && (
          <DeviceManager
            hrDevice={hrDevice}
            secondaryHrDevice={secondaryHrDevice}
            trainerDevice={trainerDevice}
            primaryHrBpm={currentHr?.bpm ?? null}
            secondaryHrBpm={currentSecondaryHr?.bpm ?? null}
            isSimulated={isSimulated}
            onConnectHr={handleConnectHr}
            onDisconnectHr={handleDisconnectHr}
            onConnectSecondaryHr={handleConnectSecondaryHr}
            onDisconnectSecondaryHr={handleDisconnectSecondaryHr}
            onSwapHeartRateSensors={handleSwapHeartRateSensors}
            onConnectTrainer={handleConnectTrainer}
            onDisconnectTrainer={handleDisconnectTrainer}
            onConnectBoth={handleConnectBoth}
            onToggleSimulator={handleToggleSimulator}
            onStartRide={() => setActiveTab('cockpit')}
            onOpenCalibration={() => setSpindownModalOpen(true)}
            lastCalibration={controllerSettings.lastCalibration}
          />
        )}

        {activeTab === 'history' && (
          <RideHistory
            sessions={savedSessions}
            onSelectSession={(s) => {
              setActiveSessionSummary(s);
              setSummaryModalOpen(true);
            }}
            onDeleteSession={(id) => {
              deleteWorkoutSession(id);
              setSavedSessions(getSavedWorkoutSessions());
            }}
            onStartNewRide={() => {
              setActiveTab('cockpit');
              handleStartWorkout();
            }}
            onImportSession={(session) => {
              saveWorkoutSession(session);
              setSavedSessions(getSavedWorkoutSessions());
            }}
            onApplyWatchSpeedCalibration={(factor) => {
              handleUpdateSettings({ speedCalibrationFactor: factor });
            }}
          />
        )}
      </main>

      {/* Settings Modal */}
      {settingsModalOpen && (
        <SettingsModal
          settings={controllerSettings}
          zones={zones}
          onSaveSettings={handleUpdateSettings}
          onOpenSpindown={() => {
            setSettingsModalOpen(false);
            setSpindownModalOpen(true);
          }}
          onClose={() => setSettingsModalOpen(false)}
        />
      )}

      {/* Spindown & Calibration Modal */}
      {spindownModalOpen && (
        <SpindownModal
          trainer={currentTrainer}
          settings={controllerSettings}
          isSimulated={isSimulated}
          onApplyCalibration={handleUpdateSettings}
          onClose={() => setSpindownModalOpen(false)}
        />
      )}

      {/* Workout Summary Modal */}
      {summaryModalOpen && activeSessionSummary && (
        <WorkoutSummaryModal
          session={activeSessionSummary}
          zones={zones}
          onClose={() => setSummaryModalOpen(false)}
        />
      )}

      {/* Offline Status Banner */}
      <OfflineIndicator />
    </div>
  );
}
