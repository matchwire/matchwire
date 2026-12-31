import { stretchedLaneTimeouts } from "@matchwire/db/testing/lane-env";
import { vi } from "vitest";

/**
 * A file's tests and hooks start with the lane's limits times the machine's
 * load as this file starts (ADR-0056): a time limit is wall-clock time, and
 * on a machine that several sessions fill it would otherwise read the queue
 * for a core. A limit that a test states itself is left as written.
 */
vi.setConfig(stretchedLaneTimeouts());
