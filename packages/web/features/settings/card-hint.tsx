/** What a card says to do next; a part between backticks is a command or a name to type. */
export function CardHint({ text }: { text: string }) {
  return (
    <p className="text-muted-foreground text-xs break-words">
      {text.split("`").map((part, i) =>
        i % 2 === 1 ? (
          <code key={i} className="font-mono">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </p>
  );
}
