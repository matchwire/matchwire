import { homes } from "@/lib/home-messages";
import { IntentLink } from "@/components/intent-link";
import { MatchwireLockup } from "@/components/matchwire-lockup";
import { docsLocales, docsOrigin, docsUrl, homeUrl, isDocsLocale, localeNames } from "@/lib/i18n";
import { notFound } from "next/navigation";

type Props = { params: Promise<{ lang: string }> };

export async function generateMetadata({ params }: Props) {
  const { lang } = await params;
  if (!isDocsLocale(lang)) notFound();
  const { title, description } = homes[lang];
  const languages = Object.fromEntries(
    docsLocales.map((locale) => [locale, new URL(homeUrl(locale), docsOrigin).href]),
  );
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: languages[lang], languages },
  };
}

const link =
  "py-2 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4";
const row = "flex flex-wrap justify-center gap-x-5";

export default async function HomePage({ params }: Props) {
  const { lang } = await params;
  if (!isDocsLocale(lang)) notFound();
  const copy = homes[lang];
  const index = docsUrl(lang, []);
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-6 p-6 text-center">
      <MatchwireLockup height={32} />
      <div className="max-w-xl">
        <h1 className="mb-4 text-balance text-2xl font-bold">{copy.title}</h1>
        <p className="text-pretty leading-7">{copy.description}</p>
        <p className="mt-3 text-pretty leading-7 text-fd-muted-foreground">{copy.market}</p>
      </div>
      <IntentLink
        href={index}
        className="rounded-lg bg-fd-primary px-5 py-3 font-semibold text-fd-primary-foreground focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-fd-primary"
      >
        {copy.action}
      </IntentLink>
      <nav aria-label={copy.guides} className="flex max-w-xl flex-col gap-2">
        <div className={row}>
          <IntentLink className={link} href={docsUrl(lang, ["why-matchwire"])}>
            {copy.story}
          </IntentLink>
          <IntentLink className={link} href={`${index}#${copy.operationsId}`}>
            {copy.operations}
          </IntentLink>
          <IntentLink className={link} href={docsUrl(lang, ["architecture"])}>
            {copy.architecture}
          </IntentLink>
          <IntentLink className={link} href={docsUrl(lang, ["mcp-by-example"])}>
            {copy.example}
          </IntentLink>
          <IntentLink className={link} href={docsUrl(lang, ["mcp"])}>
            {copy.reference}
          </IntentLink>
        </div>
        <div className={`${row} border-t border-fd-border pt-2`}>
          <IntentLink className={link} href={docsUrl(lang, ["getting-started"])}>
            {copy.manual}
          </IntentLink>
          <IntentLink className={link} href={docsUrl(lang, ["connect"])}>
            {copy.connect}
          </IntentLink>
        </div>
        <a
          className={link}
          href={`https://matchwire.ai/${lang === "en" ? "" : `${lang.toLowerCase()}/`}`}
        >
          {copy.official}
        </a>
      </nav>
      <nav aria-label={copy.language} className={row}>
        {docsLocales.map((locale) => (
          <IntentLink
            key={locale}
            lang={locale}
            hrefLang={locale}
            href={homeUrl(locale)}
            aria-current={locale === lang ? "page" : undefined}
            className={`${link} aria-[current]:font-bold`}
          >
            {localeNames[locale]}
          </IntentLink>
        ))}
      </nav>
    </main>
  );
}
