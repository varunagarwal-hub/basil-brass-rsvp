// Public surface of the pure engine.
export * from "./types";
export { parseWorkbook } from "./parse";
export { validate } from "./validate";
export { classifyFallback, stripQuoted } from "./classify";
export { allocate } from "./allocate";
export { startRun, planOutreach, applyReply, nextReminderAt } from "./lifecycle";
export { buildReport, closeRun, dietaryLabel } from "./report";
export { simulate } from "./simulate";
export { subjectFor, subjectPrefix } from "./subjects";
export { isReservedAddress, isValidEmail } from "./address";
