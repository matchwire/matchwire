import { useTranslation } from "react-i18next";
import { createContext, useContext } from "react";
import type { loader } from "../root";
import { STANDALONE_LINK_CLASSES } from "./ui/cn";
import { DropdownMenuItem } from "./ui/dropdown-menu";

export const OperatorHelpContext = createContext<
  Awaited<ReturnType<typeof loader>>["operatorHelp"] | undefined
>(undefined);

export function OperatorHelp({
  audience = "visitor",
  menu = false,
}: {
  audience?: "visitor" | "candidate" | "employer";
  menu?: boolean;
}) {
  const { t } = useTranslation("shell");
  const links = useContext(OperatorHelpContext)?.[audience];
  if (!links?.help && !links?.support) return null;

  const items = (["help", "support"] as const).map((kind) => {
    const href = links[kind];
    if (!href) return null;
    const link = (
      <a
        key={kind}
        className={menu ? "no-underline" : STANDALONE_LINK_CLASSES}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
      >
        {kind === "help" ? t("account.help") : t("account.support")}
      </a>
    );
    return menu ? (
      <DropdownMenuItem key={kind} asChild>
        {link}
      </DropdownMenuItem>
    ) : (
      link
    );
  });
  return menu ? (
    items
  ) : (
    <p className="mt-4 flex flex-wrap justify-center gap-x-4 text-sub">{items}</p>
  );
}
