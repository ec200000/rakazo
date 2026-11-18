// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`, "");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});

const { ComputerGroup, computerChoice } = await import("./bot-settings-sections");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("bot computer choice", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(props: Partial<Parameters<typeof ComputerGroup>[0]>) {
    act(() =>
      root.render(
        <ComputerGroup
          computerMode="dedicated"
          onComputerModeChange={() => undefined}
          memoryProviderConfigured={false}
          memoryScope={null}
          onMemoryScopeChange={() => undefined}
          {...props}
        />,
      ),
    );
  }

  it("reads a bot on its owner's PC as My PC", () => {
    expect(computerChoice({ computerMode: "dedicated", computerOnUserDevice: true })).toBe(
      "device",
    );
    expect(computerChoice({ computerMode: "team" })).toBe("team");
  });

  it("offers My PC only to the owner, and keeps it shown while chosen", () => {
    render({});
    expect(container.querySelector('[data-testid="computer-choice-device"]')).toBeNull();
    const onChange = vi.fn();
    render({ allowDevice: true, onComputerModeChange: onChange });
    const device = container.querySelector<HTMLButtonElement>(
      '[data-testid="computer-choice-device"]',
    );
    expect(device?.textContent).toBe("My PC");
    act(() => device?.click());
    expect(onChange).toHaveBeenCalledWith("device");
    render({ computerMode: "device", devices: [] });
    expect(container.querySelector('[data-testid="computer-choice-device"]')).not.toBeNull();
  });

  it("shows whether the owner's PC is connected", () => {
    render({
      computerMode: "device",
      devices: [{ deviceId: "d1", name: "Office PC", connected: true }],
    });
    const status = () =>
      container.querySelector('[data-testid="device-computer-status"]')?.textContent;
    expect(status()).toBe("Connected to Office PC");
    render({
      computerMode: "device",
      devices: [{ deviceId: "d1", name: "Office PC", connected: false }],
    });
    expect(status()).toBe("Offline. Open the Rakazo app on Office PC to use this computer.");
    render({ computerMode: "dedicated", devices: [] });
    expect(status()).toBeUndefined();
  });
});
