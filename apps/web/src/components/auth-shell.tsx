import Image from "next/image";
import Link from "next/link";

/** Centered card used by the sign-in pages. */
export function AuthShell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="flex flex-1 flex-col items-center px-4 py-10 sm:py-20">
      <Link
        href="/"
        className="mb-8 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-teal"
      >
        <Image src="/logo.svg" alt="Stebritra home" width={141} height={60} priority />
      </Link>
      <section
        aria-labelledby="auth-title"
        className="w-full max-w-sm rounded-2xl border border-slate/15 bg-navy-2/80 p-6 shadow-xl sm:p-8"
      >
        <h1 id="auth-title" className="mb-6 text-2xl font-bold tracking-tight">
          {title}
        </h1>
        {children}
      </section>
    </main>
  );
}

export function LoadingText() {
  return <p className="text-slate">Loading…</p>;
}
