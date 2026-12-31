"use client";

import "./global.css";
import { RecoveryPage } from "@/components/recovery-page";

export default function GlobalError() {
  return <RecoveryPage status={500} />;
}
