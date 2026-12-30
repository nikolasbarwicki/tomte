import { cn } from "@/lib/utils";

/**
 * A brand mark from `public/providers`. A `-color` file keeps its own colours; any other is one colour and is painted in the text
 * colour, so it shows on both themes. The name always stands beside it, so it is hidden from assistive technology.
 */
export function ProviderMark({ mark, className }: { mark: string; className?: string }) {
  const url = `/providers/${mark}.svg`;
  return mark.endsWith("-color") ? (
    <img src={url} alt="" className={cn("shrink-0", className)} />
  ) : (
    <span
      aria-hidden
      className={cn("inline-block shrink-0 bg-current", className)}
      style={{ mask: `url(${url}) center / contain no-repeat` }}
    />
  );
}
