// Launched only by the owned-world supervisor after the network preload.
import "./edition-setup";
import type { AddressInfo } from "node:net";
import { createApp } from "../app";
import { listenForTests } from "./listen-for-tests";
// The parent owns the process group. This process starts no worker and delivers nothing
// itself; a delivery world's separate worker child does (`quality-delivery-worker.ts`).
process.once("disconnect", () => process.exit(1));
// The client is the test worker, which reuses its connections and cannot run
// its own idle close while it is busy: no keep-alive timer here (ADR-0178).
const { server } = await listenForTests(createApp());
process.send?.({ port: (server.address() as AddressInfo).port });
