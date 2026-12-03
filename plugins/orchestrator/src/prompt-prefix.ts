/**
 * docs/25 C-4: the decision prompt is assembled as a **stable prefix** plus a
 * volatile tail. The prefix holds authored text that only changes when a prompt
 * asset is bumped; project name, live task, history, current time, the message
 * and the per-turn ticket all go last. A changed turn ticket therefore never
 * invalidates the cached prefix.
 */

import {
  FRONT_DESK_DATA_LAYER,
  FRONT_DESK_IDENTITY,
  decisionContractLines,
  decisionRuleLines,
  hashPromptText,
  mediaToolLines,
} from './prompt-assets.js'

/** Literal placeholder inside the prefix; the tail carries the real ticket. */
export const PROMPT_PREFIX_TURN_PLACEHOLDER = '<turnId>'

/**
 * The stable bytes. `toolsEnabled` / `writeToolsEnabled` select a mode variant
 * (the tool face is deployment config, not per-turn data); `turnId` is never
 * embedded here.
 */
export function stablePrefixLines(
  toolsEnabled = false,
  writeToolsEnabled = false,
  mediaToolsEnabled = false,
): string[] {
  return [
    FRONT_DESK_IDENTITY,
    FRONT_DESK_DATA_LAYER,
    ...decisionContractLines(
      toolsEnabled,
      writeToolsEnabled,
      writeToolsEnabled ? PROMPT_PREFIX_TURN_PLACEHOLDER : '',
    ),
    ...decisionRuleLines(toolsEnabled),
    ...mediaToolsEnabled ? mediaToolLines(PROMPT_PREFIX_TURN_PLACEHOLDER) : [],
  ]
}

export function stablePrefixText(
  toolsEnabled = false,
  writeToolsEnabled = false,
  mediaToolsEnabled = false,
): string {
  return stablePrefixLines(toolsEnabled, writeToolsEnabled, mediaToolsEnabled).join('\n')
}

/** 12-hex short hash for logs, e.g. `prompt-prefix@a1b2c3d4e5f6`. */
export function buildStablePrefixHash(
  toolsEnabled = false,
  writeToolsEnabled = false,
  mediaToolsEnabled = false,
): string {
  return hashPromptText(stablePrefixText(toolsEnabled, writeToolsEnabled, mediaToolsEnabled)).slice(0, 12)
}
