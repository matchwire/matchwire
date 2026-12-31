# @matchwire/sms

[Package map](../README.md) · [Development](../../docs/development/README.md)

The shared outbound SMS boundary. Provider selection, allowed destination
countries, and per-person daily spend limits apply to every send. It also
deletes the provider's record of a message that was sent.

## Configuration

| Setting                                                     | Behavior                                          |
| ----------------------------------------------------------- | ------------------------------------------------- |
| `MW_SMS_PROVIDER` unset                                     | Capability absent; sends return a refusal         |
| `MW_SMS_PROVIDER=log`                                       | Local development driver; logs instead of sending |
| `MW_SMS_PROVIDER=twilio`                                    | Sends through Twilio's Messages API               |
| `MW_SMS_TWILIO_ACCOUNT_SID`, `MW_SMS_TWILIO_FROM`           | Required for Twilio                               |
| `MW_SMS_TWILIO_API_KEY_SID`, `MW_SMS_TWILIO_API_KEY_SECRET` | Recommended credential: a revocable API key pair  |
| `MW_SMS_TWILIO_AUTH_TOKEN`                                  | Accepted instead of the key pair; not recommended |
| `MW_SMS_ALLOWED_COUNTRIES`                                  | Destination-country allowlist; defaults to Japan  |
| `MW_SMS_DAILY_LIMIT_PER_PERSON`                             | Daily cap; defaults to 10                         |
| `MW_SMS_STATUS_CALLBACK_SECRET`                             | Delivery-status callback credential; optional     |
| `MW_PUBLIC_BACKEND_URL`                                     | Where the status receiver lives (https origin)    |

`isSmsConfigured()` supports feature visibility. A named but broken provider
configuration fails at use time; it is distinct from an intentionally absent
provider. Exactly one Twilio credential shape may be set: the key pair and the
auth token together, or half a key pair, fail at use time naming the variables.
The key pair is recommended because a key can be revoked on its own; a Twilio
Standard key is not scoped to sending (it reaches every REST API except
Accounts and Keys), so treat a leaked key as broad account access, not as a
send-only credential. The same credential deletes message records (below), so
a Twilio Restricted key that may only send is not enough: sends work and every
deletion fails.
See [config.ts](src/config.ts) and [country.ts](src/country.ts) for the
accepted values.

Delivery status is optional and Twilio-only. With `MW_SMS_STATUS_CALLBACK_SECRET`
set, every send carries a `StatusCallback` URL built from the origin of
`MW_PUBLIC_BACKEND_URL` (which must then be https) with the secret as an HTTP
Basic password; the backend's `POST /webhooks/twilio/sms-status` verifies it
in constant time and records the provider's status in the delivery ledgers of
[db](../db/README.md) — the notification attempt log for reminder sends, the
per-send receipt for verification and two-factor codes — in one write. Unset,
sends carry no callback. The pure pieces —
the route path, the status vocabulary and its ranking, the form read and the
credential check — live in [status-callback.ts](src/status-callback.ts).

## Deleting a message's record

`deleteSmsRecord(providerMessageId)` deletes one message's record — the
destination number and the body — at the provider, and cannot be undone. The
worker calls it for each message of a person who was erased or closed their
candidate account ([jobs](../jobs/README.md#sms-records-that-were-not-deleted)).
It returns when the record is gone or was already missing, and throws
otherwise: on a refusal, on network trouble, on an id that is not a Twilio
message sid, and when `MW_SMS_PROVIDER` is unset or `log`, since the record
still stands at the provider that sent the message. Twilio refuses to delete a
message it is still processing, so the caller has to be able to try again. The
thrown message carries the HTTP status and Twilio's error code only.

## Integration and checks

`sendSms` accepts injected dependencies, including an `SmsSpendStore` for atomic
budget accounting. The real ledger is implemented by [db](../db/README.md);
this package has no database dependency. Handle the typed result/refusal from
[types.ts](src/types.ts) rather than assuming an attempted send was delivered.

```bash
pnpm --filter @matchwire/sms test
pnpm --filter @matchwire/sms typecheck
```

Run from the repository root. Unit tests exercise the provider boundary with
injected dependencies; they do not establish real carrier delivery.
