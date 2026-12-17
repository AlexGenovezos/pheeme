import { readJson, removeItem, writeJson } from "../lib/storage";
import { type StepId, stepIndex } from "./steps";

const KEY = "pheeme.onboarding.v1";

/** Saved so a user can quit and resume. Never holds the client secret. */
export interface Progress {
  /** "intro" until the user starts the guide. */
  step: StepId | "intro";
  clientId: string;
}

export function loadProgress(): Progress {
  const empty: Progress = { step: "intro", clientId: "" };
  const saved = readJson(KEY) as Partial<Progress> | undefined;
  // Unknown steps (including "welcome", which the intro replaced) start over at the intro.
  if (!saved || typeof saved.step !== "string" || stepIndex(saved.step as StepId) === -1) {
    return empty;
  }
  // The secret isn't saved, so anything after the credentials form resumes there.
  const step =
    stepIndex(saved.step as StepId) > stepIndex("credentials") ? "credentials" : saved.step;
  return { step, clientId: typeof saved.clientId === "string" ? saved.clientId : "" };
}

export function saveProgress(progress: Progress) {
  writeJson(KEY, progress);
}

export function clearProgress() {
  removeItem(KEY);
}
