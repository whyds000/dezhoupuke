'use strict';

const DEFAULT_CONFIG = Object.freeze({
  maxPlayers: 6,
  startingChips: 2000,
  turnTimeoutSeconds: 30, // 15 | 30 | 60 | 0 (unlimited)
  initialSmallBlind: 10,
  initialBigBlind: 20,
  blindIncreaseMode: 'time', // 'time' | 'hands'
  blindIncreaseInterval: 5, // minutes (3-15) or hands (5-20)
  blindScheduleType: 'preset', // 'preset' | 'double'
});

const PRESET_MULTIPLIERS = [
  1, 1.5, 2.5, 5, 7.5, 10, 15, 20, 30, 50, 75, 100, 150, 200, 300, 500,
];

const ALLOWED_TIMEOUTS = new Set([0, 15, 30, 60]);

/**
 * Validate and normalize table/tournament configuration.
 * Throws an Error with a user-facing message if invalid.
 */
function validateConfig(input, baseConfig = DEFAULT_CONFIG) {
  const merged = { ...baseConfig, ...(input || {}) };

  const maxPlayers = Number(merged.maxPlayers);
  if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 9) {
    throw new Error('人数上限必须为 2 ~ 9 之间的整数');
  }

  const startingChips = Number(merged.startingChips);
  if (!Number.isInteger(startingChips) || startingChips < 500 || startingChips > 100000) {
    throw new Error('初始筹码必须为 500 ~ 100,000 之间的整数');
  }

  const turnTimeoutSeconds = Number(merged.turnTimeoutSeconds);
  if (!ALLOWED_TIMEOUTS.has(turnTimeoutSeconds)) {
    throw new Error('单步思考时间仅支持 15秒 / 30秒 / 60秒 / 不限时(0)');
  }

  const initialSmallBlind = Number(merged.initialSmallBlind);
  const initialBigBlind = Number(merged.initialBigBlind);
  if (!Number.isInteger(initialSmallBlind) || initialSmallBlind < 1) {
    throw new Error('初始小盲必须为正整数');
  }
  if (!Number.isInteger(initialBigBlind) || initialBigBlind < initialSmallBlind) {
    throw new Error('初始大盲必须为大于等于小盲的整数');
  }
  if (initialBigBlind > startingChips) {
    throw new Error('初始大盲不能超过初始筹码');
  }

  const blindIncreaseMode = merged.blindIncreaseMode;
  if (blindIncreaseMode !== 'time' && blindIncreaseMode !== 'hands') {
    throw new Error('涨盲触发方式仅支持按时间(time)或按手数(hands)');
  }

  const blindIncreaseInterval = Number(merged.blindIncreaseInterval);
  if (blindIncreaseMode === 'time') {
    if (!Number.isInteger(blindIncreaseInterval) || blindIncreaseInterval < 3 || blindIncreaseInterval > 15) {
      throw new Error('按时间涨盲间隔必须为 3 ~ 15 分钟');
    }
  } else {
    if (!Number.isInteger(blindIncreaseInterval) || blindIncreaseInterval < 5 || blindIncreaseInterval > 20) {
      throw new Error('按手数涨盲间隔必须为 5 ~ 20 手');
    }
  }

  const blindScheduleType = merged.blindScheduleType;
  if (blindScheduleType !== 'preset' && blindScheduleType !== 'double') {
    throw new Error('涨盲规则仅支持预设阶梯表(preset)或翻倍(double)');
  }

  return {
    maxPlayers,
    startingChips,
    turnTimeoutSeconds,
    initialSmallBlind,
    initialBigBlind,
    blindIncreaseMode,
    blindIncreaseInterval,
    blindScheduleType,
  };
}

/**
 * Compute SB/BB for a 0-based blind level index.
 */
function getBlindLevel(config, levelIndex) {
  const idx = Math.max(0, Math.floor(levelIndex));
  const baseSB = config.initialSmallBlind;
  const baseBB = config.initialBigBlind;

  if (config.blindScheduleType === 'double') {
    const mult = Math.pow(2, idx);
    return {
      level: idx + 1,
      smallBlind: Math.round(baseSB * mult),
      bigBlind: Math.round(baseBB * mult),
    };
  }

  // Preset stepped table; beyond the table, double from the last multiplier
  let mult;
  if (idx < PRESET_MULTIPLIERS.length) {
    mult = PRESET_MULTIPLIERS[idx];
  } else {
    const extra = idx - PRESET_MULTIPLIERS.length + 1;
    mult = PRESET_MULTIPLIERS[PRESET_MULTIPLIERS.length - 1] * Math.pow(2, extra);
  }

  return {
    level: idx + 1,
    smallBlind: Math.round(baseSB * mult),
    bigBlind: Math.round(baseBB * mult),
  };
}

module.exports = {
  DEFAULT_CONFIG,
  validateConfig,
  getBlindLevel,
};
