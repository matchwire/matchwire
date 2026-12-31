import { docsLocales, homeUrl } from "@/lib/i18n";

const guidance = {
  en: ["Page not found.", "This page could not load.", "Back to the documentation home"],
  ja: ["ページが見つかりません。", "ページを読み込めませんでした。", "マニュアルのトップに戻る"],
  "zh-Hans": ["找不到该页面。", "无法加载该页面。", "返回手册首页"],
  "zh-Hant": ["找不到此頁面。", "無法載入此頁面。", "回到手冊首頁"],
};

// One static document for every path. Recovery must also work without the router.
export function RecoveryPage({ status }: { status: 404 | 500 }) {
  return (
    <html lang="en">
      <body>
        <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center gap-6 p-6">
          <h1 className="text-2xl font-bold">{status} — matchwire</h1>
          {docsLocales.map((locale) => {
            const [missing, failure, home] = guidance[locale];
            return (
              <p key={locale} lang={locale}>
                {status === 404 ? missing : failure}{" "}
                <a href={homeUrl(locale)} className="underline underline-offset-4">
                  {home}
                </a>
              </p>
            );
          })}
        </main>
      </body>
    </html>
  );
}
