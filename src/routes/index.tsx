import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "ORDRA — Orders, organised" },
      { name: "description", content: "ORDRA — Orders, organised. Order management for bakeries and their customers." },
    ],
  }),
  component: Home,
});

function Home() {
  const navigate = useNavigate();

  useEffect(() => {
    // If this customer has visited their link before, send them straight there
    const savedSlug = localStorage.getItem("pb-customer-slug");
    if (savedSlug) {
      navigate({ to: "/order/$slug", params: { slug: savedSlug }, replace: true });
    }
  }, [navigate]);

  return (
    <div className="min-h-screen bg-[#f1f5f9] flex flex-col items-center justify-center p-6 text-center">
      <img src="/icons/icon-192.png" alt="ORDRA" className="w-20 h-20 rounded-2xl shadow-md mb-5" />
      <h1 className="text-3xl font-extrabold tracking-wide text-[#0f172a] mb-1">ORDRA</h1>
      <p className="text-sm font-semibold text-[#64748b] mb-6">Orders, organised.</p>
      <p className="text-[#475569] mb-8 max-w-xs">
        Use the personal link sent to you to access your order page.
      </p>
      <p className="text-sm text-[#64748b]">
        Don't have a link?{" "}
        <a href="tel:+27000000000" className="text-[#2a3a8f] underline">
          Contact us
        </a>
      </p>
      <div className="absolute bottom-6 right-6">
        <Link to="/admin" className="text-xs text-[#94a3b8] hover:text-[#64748b]">
          Admin
        </Link>
      </div>
    </div>
  );
}