import { Trans } from "@lingui/react/macro";
import type {
  CapabilityInstall,
  IntegrationCatalogResult,
  IntegrationCatalogSurface,
  McpSourcePreset,
} from "@rakazo/contracts";
import {
  Button,
  Field,
  FieldDescription,
  FieldLabel,
  Input,
  NativeSelect,
  NativeSelectOption,
} from "@rakazo/ui-web";
import { useState } from "react";
import { ViewTitle } from "./parts";

export type SourceKind = "mcp" | "api" | "graphql";

export type SourceForm = ReturnType<typeof useSourceForm>;

/** The fields of a custom MCP, OpenAPI, or GraphQL connector; each start fills them afresh. */
export function useSourceForm() {
  const [sourceKind, setSourceKind] = useState<SourceKind | null>(null);
  const [sourcePreset, setSourcePreset] = useState<McpSourcePreset | null>(null);
  const [sourceName, setSourceName] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [credential, setCredential] = useState("");
  const [authType, setAuthType] = useState<"none" | "bearer" | "header">("bearer");
  const [authName, setAuthName] = useState("x-api-key");
  const [sourceHint, setSourceHint] = useState<string | null>(null);
  /** The connection being edited; null when adding one. */
  const [editing, setEditing] = useState<{ id: string; urlLocked: boolean } | null>(null);

  function start(kind: SourceKind, preset: McpSourcePreset | null) {
    setEditing(null);
    setSourceKind(kind);
    setSourcePreset(preset);
    setSourceHint(null);
    setSourceName(preset?.name ?? "");
    setSourceUrl(preset?.url ?? "");
    setCredential("");
    setAuthType(preset ? "bearer" : "none");
    setAuthName("x-api-key");
  }

  /** A domain search result prefills the form with what it found. */
  function startFromCatalog(
    result: IntegrationCatalogResult,
    surface: IntegrationCatalogSurface,
    source: string,
  ) {
    setSourceKind(surface.kind === "mcp" ? "mcp" : "api");
    setSourcePreset(null);
    setSourceName(result.name);
    setSourceUrl(source);
    setCredential("");
    setAuthType(surface.auth?.type ?? "none");
    setAuthName(surface.auth?.headerName ?? "x-api-key");
    setSourceHint(surface.auth?.note ?? null);
  }

  /** Opens an existing connection to change its name, URL or key. */
  function startEdit(install: CapabilityInstall) {
    const operations = Array.isArray(install.config.operations)
      ? (install.config.operations as Array<{ id?: unknown }>)
      : [];
    // Azure DevOps and Jenkins use the server's address; only the person's key can change.
    const urlLocked = operations.some(
      (operation) =>
        typeof operation.id === "string" &&
        (operation.id.startsWith("ado_") || operation.id.startsWith("jenkins_")),
    );
    setEditing({ id: install.id, urlLocked });
    setSourceKind(install.kind === "graphql" ? "graphql" : install.kind === "mcp" ? "mcp" : "api");
    setSourcePreset(null);
    setSourceHint(null);
    setSourceName(install.name);
    setSourceUrl(install.source);
    setCredential("");
  }

  function close() {
    setSourceKind(null);
    setSourceHint(null);
    setEditing(null);
  }

  return {
    sourceKind,
    setSourceKind,
    sourcePreset,
    sourceName,
    setSourceName,
    sourceUrl,
    setSourceUrl,
    credential,
    setCredential,
    authType,
    setAuthType,
    authName,
    setAuthName,
    sourceHint,
    editing,
    start,
    startEdit,
    startFromCatalog,
    close,
  };
}

export function SourceFormView({
  form,
  installing,
  sourceError,
  onBack,
  onSubmit,
}: {
  form: SourceForm;
  installing: boolean;
  sourceError: string | null;
  onBack: () => void;
  onSubmit: () => void;
}) {
  const {
    sourceKind,
    sourcePreset,
    sourceName,
    setSourceName,
    sourceUrl,
    setSourceUrl,
    credential,
    setCredential,
    authType,
    setAuthType,
    authName,
    setAuthName,
    sourceHint,
    editing,
  } = form;
  if (!sourceKind) return null;
  // Editing keeps the connection's authentication; only its name, URL and key change.
  const custom = !sourcePreset && !editing;
  return (
    <div data-testid="integrations-source-form" className="max-w-xl space-y-6">
      <ViewTitle
        title={
          editing ? (
            <Trans>Edit {sourceName}</Trans>
          ) : sourcePreset ? (
            sourcePreset.name
          ) : sourceKind === "mcp" ? (
            <Trans>MCP server</Trans>
          ) : sourceKind === "graphql" ? (
            "GraphQL"
          ) : (
            "OpenAPI"
          )
        }
        onBack={onBack}
      />
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <Field>
          <FieldLabel htmlFor="source-name">
            <Trans>Name</Trans>
          </FieldLabel>
          <Input
            id="source-name"
            value={sourceName}
            onChange={(event) => setSourceName(event.target.value)}
            autoFocus
          />
        </Field>
        {!sourcePreset?.url ? (
          <Field>
            <FieldLabel htmlFor="source-url">URL</FieldLabel>
            <Input
              id="source-url"
              value={sourceUrl}
              disabled={editing?.urlLocked}
              onChange={(event) => setSourceUrl(event.target.value)}
              placeholder={
                sourcePreset?.urlPlaceholder ??
                (sourceKind === "mcp"
                  ? "https://example.com/mcp"
                  : sourceKind === "graphql"
                    ? "https://example.com/graphql"
                    : "https://example.com/openapi.json")
              }
            />
          </Field>
        ) : null}
        {custom ? (
          <Field>
            <FieldLabel htmlFor="source-auth">
              <Trans>Authentication</Trans>
            </FieldLabel>
            <NativeSelect
              id="source-auth"
              className="w-full"
              value={authType}
              onChange={(event) => setAuthType(event.target.value as typeof authType)}
            >
              <NativeSelectOption value="none">
                <Trans>No authentication</Trans>
              </NativeSelectOption>
              <NativeSelectOption value="bearer">
                <Trans>Bearer token</Trans>
              </NativeSelectOption>
              <NativeSelectOption value="header">
                <Trans>API key header</Trans>
              </NativeSelectOption>
            </NativeSelect>
          </Field>
        ) : null}
        {custom && authType === "header" ? (
          <Field>
            <FieldLabel htmlFor="source-header">
              <Trans>Header name</Trans>
            </FieldLabel>
            <Input
              id="source-header"
              value={authName}
              onChange={(event) => setAuthName(event.target.value)}
            />
          </Field>
        ) : null}
        {editing?.urlLocked ? (
          <p className="-mt-2 text-body-sm text-muted-foreground">
            <Trans>This connection uses the server's address; you can change your key.</Trans>
          </p>
        ) : null}
        {editing || !custom || authType !== "none" ? (
          <Field>
            <FieldLabel htmlFor="source-credential">
              {sourcePreset?.credentialLabel ??
                (sourcePreset ? <Trans>Bearer token</Trans> : <Trans>Credential</Trans>)}
            </FieldLabel>
            <Input
              id="source-credential"
              type="password"
              autoComplete="new-password"
              value={credential}
              placeholder={editing ? "••••••••" : undefined}
              onChange={(event) => setCredential(event.target.value)}
            />
            <FieldDescription>
              {editing ? (
                <Trans>Leave empty to keep the current key.</Trans>
              ) : (
                <Trans>Credentials are encrypted and never sent to the model.</Trans>
              )}
            </FieldDescription>
          </Field>
        ) : null}
        {sourceHint ? <p className="text-body text-muted-foreground">{sourceHint}</p> : null}
        {sourceError ? (
          <p role="alert" className="text-body text-destructive">
            {sourceError}
          </p>
        ) : null}
        <Button type="submit" disabled={installing}>
          {installing ? (
            <Trans>Verifying…</Trans>
          ) : editing ? (
            <Trans>Verify and save</Trans>
          ) : (
            <Trans>Verify and add</Trans>
          )}
        </Button>
      </form>
    </div>
  );
}
