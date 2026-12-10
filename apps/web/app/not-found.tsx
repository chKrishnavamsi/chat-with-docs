export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-xl font-semibold">Page not found</h1>
      <p className="text-muted">There is nothing at this address.</p>
      {/* A full load, so that this also works from the static 404 page. */}
      <a href="/" className="btn btn-primary">
        Go to your documents
      </a>
    </main>
  );
}
