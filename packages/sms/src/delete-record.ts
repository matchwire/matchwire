import { resolveSmsConfig, type SmsEnv } from "./config";
import { deleteViaTwilio } from "./drivers/twilio";

export interface DeleteSmsRecordDeps {
  /** Read at call time, never at module load, so tests can stub per case. */
  env?: SmsEnv;
  /** Injectable for driver tests; production uses the global. */
  fetchFn?: typeof fetch;
}

/**
 * Delete the provider's own record of one sent message — the destination
 * number and the body. It returns only when the record is gone; everything
 * else THROWS, the caller's retry machinery owning the schedule. A deployment
 * without a real provider throws as well: the id names a message an earlier
 * configuration sent, so its record still stands at that provider, and the
 * failure is how the operator learns it. The deletion cannot be undone.
 */
export async function deleteSmsRecord(
  providerMessageId: string,
  deps: DeleteSmsRecordDeps = {},
): Promise<void> {
  const config = resolveSmsConfig(deps.env ?? process.env);
  if (config === null) {
    throw new Error(
      "sms record deletion needs the provider that sent the message: MW_SMS_PROVIDER is unset",
    );
  }
  switch (config.provider) {
    case "twilio":
      await deleteViaTwilio(config, providerMessageId, deps.fetchFn ?? fetch);
      return;
    case "log":
      throw new Error(
        "sms record deletion needs the provider that sent the message: MW_SMS_PROVIDER is log",
      );
    default:
      // A driver added without its branch here fails the type check.
      config satisfies never;
  }
}
