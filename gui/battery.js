// Pure display rules for the battery capsule, shared by the GUI init script and tests.
// The host loads GUI plugins as plain CommonJS, so this file must stay dependency-free.

const GREEN = "#4ade80"
const AMBER = "#f5c246"
const RED = "#f87171"
const NEUTRAL = "#8b90a0"
const WARMUP_TIME_PCT = 3

function hex(value) {
  return [
    parseInt(value.slice(1, 3), 16),
    parseInt(value.slice(3, 5), 16),
    parseInt(value.slice(5, 7), 16),
  ]
}

function mix(from, to, t) {
  const a = hex(from)
  const b = hex(to)
  const channels = [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ]
  // ui.hex() only accepts #RRGGBB/#RRGGBBAA; an rgb() string throws during render.
  return `#${channels.map((c) => c.toString(16).padStart(2, "0")).join("")}`
}

/** Color by pace: `diff` is time progress minus spend progress. */
function paceColor(diff, timePct) {
  if (diff === null || diff === undefined || timePct === null || timePct === undefined) return NEUTRAL
  if (timePct < WARMUP_TIME_PCT) return GREEN
  if (diff >= 5) return GREEN
  if (diff <= -5) return RED
  return mix(AMBER, diff < 0 ? RED : GREEN, Math.abs(diff) / 5)
}

/** Remaining percent 0..100 rounded, or null when no reading or total is unavailable. */
function remainingPercent(quota) {
  if (!quota || quota.total === null || quota.total === undefined || !(quota.total > 0)) return null
  if (quota.remaining === null || quota.remaining === undefined) return null
  const pct = (quota.remaining / quota.total) * 100
  return Math.max(0, Math.min(100, Math.round(pct)))
}

function clampPct(value) {
  return value === null || value === undefined ? 0 : Math.max(0, Math.min(100, value))
}

module.exports = { paceColor, remainingPercent, clampPct }
