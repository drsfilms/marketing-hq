"use client";

import { Button } from "@/components/ui/button";

export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="mx-auto max-w-xl px-4 py-12">
      <h1 className="font-semibold">Something went wrong on this page</h1>
      <p className="mt-2 break-words text-sm text-muted-foreground">{error.message}</p>
      <Button className="mt-4" variant="outline" size="sm" onClick={reset}>Try again</Button>
    </div>
  );
}
