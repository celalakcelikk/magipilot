// First import of smoke-chat and smoke-skills: on Windows they stop here (windowsRefusal.mjs, I8).
// smoke-agent runs on Windows since Faz 5c (docs/plans/phase-5c-windows-tools.md §4.4).
import { refuseOnWindows, SMOKE_REFUSAL } from './windowsRefusal.mjs';

refuseOnWindows(SMOKE_REFUSAL);
