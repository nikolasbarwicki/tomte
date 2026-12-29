import type { ModelProvider } from "@tomte/contract/api";
import { useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { copyText } from "@/lib/clipboard.ts";

import { installHarness } from "./api.ts";

/** What a card says about its harness's CLI between the account and the models: the version, installing it and signing it in. */
export function HarnessSetup({
  provider: p,
  onChange,
}: {
  provider: ModelProvider;
  onChange: () => void;
}) {
  const [starting, startStarting] = useTransition();
  const { state, canInstall, version, error } = p.install;
  const installing = starting || state === "installing";
  return (
    <>
      {p.untested && (
        <p className="text-muted-foreground text-xs break-words">
          Tomte is tested with {version}, you have {p.cliVersion}.
        </p>
      )}
      {state === "failed" && (
        <p role="alert" className="text-destructive text-xs break-words">
          {error}
        </p>
      )}
      {canInstall && (
        <div>
          <Button
            variant="outline"
            size="sm"
            aria-label={version ? `Install ${p.name} ${version}` : `Install ${p.name}`}
            disabled={installing}
            onClick={() =>
              startStarting(async () => {
                if (await installHarness(p.id)) onChange();
              })
            }
          >
            {installing && <Spinner data-icon="inline-start" />}
            {version ? `Install ${version}` : "Install"}
          </Button>
        </div>
      )}
      {p.status === "disconnected" && p.loginCommand && (
        <LoginCommand name={p.name} command={p.loginCommand} />
      )}
      {p.status === "disconnected" && !p.loginCommand && p.connect && (
        <p className="text-muted-foreground text-xs break-words">{p.connect}</p>
      )}
    </>
  );
}

/** The command that signs the CLI in from a terminal on the host, with a button that copies it. */
function LoginCommand({ name, command }: { name: string; command: string }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-medium">
        To sign in, run this in a terminal on the host, then press Refresh
      </span>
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
    </div>
  );
}
