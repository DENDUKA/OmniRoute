import { getTranslations } from "next-intl/server";
import { PageHeader } from "@omniroute/ui-kit/page-header";
import AntigravityHttpDiagnosticsPanel from "@/shared/components/antigravityHttpDiagnostics/AntigravityHttpDiagnosticsPanel";

export async function generateMetadata() {
  const t = await getTranslations("antigravityHttpDiagnostics");
  return {
    title: t("metaTitle"),
    description: t("metaDescription"),
  };
}

export default async function AntigravityHttpDiagnosticsPage() {
  const t = await getTranslations("antigravityHttpDiagnostics");
  return (
    <div className="flex flex-col gap-6">
      <PageHeader compact title={t("title")} description={t("subtitle")} />
      <AntigravityHttpDiagnosticsPanel />
    </div>
  );
}
