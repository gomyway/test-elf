/**
 * Runtime configuration.
 *
 * The model id is the single default for the whole tool. `TESTGAP_MODEL`
 * overrides it; nothing here reads or stores credentials.
 */

/** Default model request: `auto` lets the route pick an open-weight model. */
export const DEFAULT_MODEL = "auto";

/** Wire format of the model endpoint. */
export type ModelProvider = "openai" | "anthropic";

/** Default model for the Anthropic provider when no name is configured. */
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-6";

/** Resolves `TEST_ELF_MODEL_PROVIDER`: `anthropic`, else `openai`. */
export function modelProvider(): ModelProvider {
  return process.env["TEST_ELF_MODEL_PROVIDER"] === "anthropic" ? "anthropic" : "openai";
}

function configuredModel(): string | null {
  for (const name of ["TEST_ELF_MODEL_NAME", "TESTGAP_MODEL"]) {
    const value = process.env[name];
    if (value !== undefined && value.length > 0) return value;
  }
  return null;
}

/** Resolves the model id for this run. */
export function modelId(): string {
  return (
    configuredModel() ??
    (modelProvider() === "anthropic" ? DEFAULT_ANTHROPIC_MODEL : DEFAULT_MODEL)
  );
}

/** The explicitly configured model id, or null when none was given. */
export function explicitModel(): string | null {
  return configuredModel();
}

/**
 * Default cap on the analysed repository's tracked files, applied before
 * mapping; above it the run stops instead of exhausting memory.
 */
export const DEFAULT_MAX_TRACKED_FILES = 2_000;

/** Resolves the tracked-file cap for this run. */
export function maxTrackedFiles(): number {
  const configured = Number(process.env["TESTGAP_MAX_TRACKED_FILES"]);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_TRACKED_FILES;
}

/**
 * Default heap bound, in MB, for the child process that runs the
 * memory-heavy test steps, so heap exhaustion exits instead of crashing.
 */
export const DEFAULT_MAX_OLD_SPACE_MB = 2_048;

/** Resolves the child-process heap bound for this run, in MB. */
export function maxOldSpaceMb(): number {
  const configured = Number(process.env["TESTGAP_MAX_OLD_SPACE_MB"]);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_OLD_SPACE_MB;
}

/**
 * Default output budget for one generation call.
 *
 * Generation starts at low reasoning effort with this larger answer budget
 * from the first attempt, so an answer stops ending at finish_reason length
 * inside the per-function time budget.
 */
export const DEFAULT_MAX_TOKENS = 32_768;

/**
 * Default wall-clock budget, in milliseconds, for generating one function's
 * test (all model attempts and repair passes included). Once spent, the
 * function is skipped so a slow reasoning model cannot hold up the run.
 */
export const DEFAULT_FUNCTION_BUDGET_MS = 90_000;

/** Resolves the per-function generation time budget for this run. */
export function functionBudgetMs(): number {
  const configured = Number(process.env["TESTGAP_FUNCTION_BUDGET_MS"]);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_FUNCTION_BUDGET_MS;
}

/** Resolves the generation token budget for this run. */
export function maxTokens(): number {
  const configured = Number(process.env["TESTGAP_MAX_TOKENS"]);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_TOKENS;
}
