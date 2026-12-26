import { Settling } from "./settling";

export const metadata = { title: "Checking your payment", robots: { index: false } };

export default async function ReturnPage({ searchParams }: { searchParams: Promise<{ redirect_status?: string }> }) {
  return (
    <div className="narrow">
      <Settling refused={(await searchParams).redirect_status === "failed"} />
    </div>
  );
}
