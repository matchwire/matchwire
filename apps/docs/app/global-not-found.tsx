import "./global.css";
import { RecoveryPage } from "@/components/recovery-page";

export const metadata = { title: "404 — matchwire" };

export default function NotFound() {
  return <RecoveryPage status={404} />;
}
