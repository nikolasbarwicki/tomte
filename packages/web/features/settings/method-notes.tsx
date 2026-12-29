/** Who pays for what bots use, and what the vendor's terms say about it. */
export function MethodNotes({ notes }: { notes: { billing: string; terms: string } }) {
  return (
    <ul className="text-muted-foreground flex flex-col gap-0.5 text-xs">
      <li>{notes.billing}</li>
      <li>{notes.terms}</li>
    </ul>
  );
}
