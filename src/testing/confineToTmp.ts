import { tmpdir } from "node:os";
import { configureWorkRoot } from "../workspace/workRoot.js";

// Vitest setup file: every fixture lives under the OS temp folder, so that is the tests' work root.
// No test can run git or a process anywhere else, e.g. in a real checkout.
configureWorkRoot(tmpdir());
