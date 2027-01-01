import { useTranslation } from "react-i18next";
import { ReplyAssistNoticeBody } from "./reply-assist-notice";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

/**
 * The chat's consent face (D-489): opened by Create draft while the person's
 * consent does not stand, it shows the notice, and its one solid button
 * records the consent and makes the draft in the same press. Closing it by
 * × Close, Escape or the scrim records nothing and sends nothing; focus
 * returns to the pill that opened it (§12).
 */
export function ReplyAssistConsentDialog({
  open,
  onOpenChange,
  onAgree,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The person agreed: the caller sends the draft request with the notice version. */
  onAgree: () => void;
}) {
  const { t } = useTranslation("connections");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="reply-assist-consent">
        <DialogHeader>
          <DialogTitle>{t("replyAssist.dialogTitle")}</DialogTitle>
          <DialogDescription>{t("replyAssist.what")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <ReplyAssistNoticeBody />
          <p className="m-0 text-body text-fg-muted">{t("replyAssist.stopFromChat")}</p>
        </div>
        <DialogFooter>
          <Button variant="solid" onClick={onAgree} data-testid="reply-assist-agree">
            {t("replyAssist.agree")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
