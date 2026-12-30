import { useTransition, type ComponentProps, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { copyText } from "@/lib/clipboard.ts";

import { installHarness } from "./api.ts";
import { ClaudeSignIn, IgnoredEnv } from "./claude-sign-in.tsx";
import { MethodNotes } from "./method-notes.tsx";
import { heldUp, type Provider } from "./provider-state.ts";
import { SetupHint } from "./setup-hint.tsx";

/** What a provider that is not ready needs next: its CLI, a sign-in, or another check. */
export function ProviderSetup({
  provider: p,
  onChange,
}: {
  provider: Provider;
  onChange: () => void;
}) {
  const claude = p.id === "claude";
  const { state, canInstall, version } = p.install;
  // `detail` is the CLI's path or its trouble, so it is empty when there is no CLI, also after its install failed.
  const missing = state === "missing" || !p.detail;
  if (state === "installing")
    return (
      <>
        <Working>
          Installing {p.name}
          {version && ` ${version}`}. You can leave this page.
        </Working>
        <MethodNotes notes={p.notes} />
      </>
    );
  // A CLI just installed has not said yet how to sign it in.
  if (p.checking && (p.status === "unknown" || (state === "installed" && !p.loginCommand)))
    return <Working>Asking the {p.name} CLI</Working>;

  // Claude's sign-in shows here by itself, a button beats asking again, and a remote host's answer does not change.
  const rechecks =
    !(claude && p.status === "disconnected") && !(missing && (canInstall || p.status === "failed"));
  const held = heldUp(p);
  return (
    <div className="grid grid-cols-1 gap-4">
      {held && <p className="text-sm break-words">{held}</p>}
      {p.status !== "disconnected" && p.detail && (
        <p className="text-muted-foreground font-mono text-xs break-words">{p.detail}</p>
      )}
      <CliInstall provider={p} onChange={onChange} />
      <IgnoredEnv names={p.ignoredEnv} />
      {claude && state === "installed" ? (
        <ClaudeSignIn provider={p} onChange={onChange} />
      ) : (
        <>
          {p.status === "disconnected" &&
            (p.loginCommand ? (
              <LoginCommand
                name={p.name}
                command={p.loginCommand}
                hint={p.loginHint}
                then="Check again"
              />
            ) : (
              p.connect && <SetupHint text={p.connect} />
            ))}
          <MethodNotes notes={p.notes} />
        </>
      )}
      {rechecks && (
        <div>
          <Button variant="outline" size="sm" disabled={p.checking} onClick={onChange}>
            {p.checking && <Spinner data-icon="inline-start" />}
            Check again
          </Button>
        </div>
      )}
    </div>
  );
}

const Working = ({ children }: { children: ReactNode }) => (
  <p className="text-muted-foreground flex items-center gap-2 text-sm">
    <Spinner aria-hidden />
    <span className="min-w-0">{children}</span>
  </p>
);

/** What there is to say of the CLI itself: an untested version, why its install failed, and the button that installs Tomte's own. */
export function CliInstall({
  provider: p,
  onChange,
}: {
  provider: Provider;
  onChange: () => void;
}) {
  const { state, canInstall, version, error } = p.install;
  if (!p.untested && state !== "failed" && !canInstall) return null;
  return (
    <div className="grid grid-cols-1 justify-items-start gap-2">
      {p.untested && (
        <p className="text-sm break-words">
          Tomte is tested with {version}, you have {p.cliVersion}.
        </p>
      )}
      {state === "failed" && (
        <p role="alert" className="text-destructive text-sm break-words">
          {error}
        </p>
      )}
      {canInstall && (
        <InstallButton
          provider={p}
          variant={p.status === "connected" ? "outline" : "default"}
          onChange={onChange}
        >
          {version ? `Install ${p.name} ${version}` : `Install ${p.name}`}
        </InstallButton>
      )}
    </div>
  );
}

/** Installs the provider's CLI on the host. */
export function InstallButton({
  provider: p,
  onStart,
  onChange,
  children,
  ...props
}: {
  provider: Provider;
  onStart?: () => void;
  onChange: () => void;
} & Pick<ComponentProps<typeof Button>, "variant" | "className" | "aria-label" | "children">) {
  const [starting, startStarting] = useTransition();
  const installing = starting || p.install.state === "installing";
  return (
    <Button
      size="sm"
      {...props}
      disabled={installing}
      onClick={() => {
        onStart?.();
        startStarting(async () => {
          if (await installHarness(p.id)) onChange();
        });
      }}
    >
      {installing && <Spinner data-icon="inline-start" />}
      {children}
    </Button>
  );
}

/** The command that signs the CLI in from a terminal on the host, with a button that copies it. `then` is the button to press after. */
export function LoginCommand({
  name,
  command,
  hint,
  then,
}: {
  name: string;
  command: string;
  hint: string | null;
  then: "Check again" | "Refresh";
}) {
  return (
    <div className="grid grid-cols-1 gap-2">
      <p className="text-sm">Run this in a terminal on the host, then press {then}.</p>
      <div className="flex items-start gap-2">
        <code className="bg-muted min-w-0 flex-1 rounded-md p-2 font-mono text-xs break-words">
          {command}
        </code>
        <Button
          variant="outline"
          size="sm"
          aria-label={`Copy the ${name} sign-in command`}
          onClick={() => void copyText(command, "Command")}
        >
          Copy
        </Button>
      </div>
      {hint && <SetupHint text={hint} />}
    </div>
  );
}
