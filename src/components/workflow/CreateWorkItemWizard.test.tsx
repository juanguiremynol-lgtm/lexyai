/** @vitest-environment jsdom */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const testState = vi.hoisted(() => {
  const existingClient = { id: "cliente-existente", name: "Cliente de ensayo", id_number: null };
  const newClient = { id: "cliente-nuevo", name: "Cliente sintético nuevo", id_number: null };
  return {
    existingClient,
    newClient,
    catalogMissing: false,
    catalogFilters: vi.fn(),
    insertClient: vi.fn(),
    createMatter: vi.fn(),
    resetLookup: vi.fn(),
  };
});

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { getUser: async () => ({ data: { user: { id: "operador-ensayo" } } }) },
    from: (table: string) => {
      if (table === "clients") {
        return {
          select: () => ({ order: async () => ({ data: [testState.existingClient], error: null }) }),
          insert: (client: unknown) => {
            testState.insertClient(client);
            return { select: () => ({ single: async () => ({ data: testState.newClient, error: null }) }) };
          },
        };
      }
      if (table !== "workflow_stages_global") throw new Error(`Unexpected query: ${table}`);
      let workflow = "";
      const query = {
        select: () => query,
        eq: (key: string, value: string | boolean) => {
          testState.catalogFilters(key, value);
          if (key === "workflow_type") workflow = String(value);
          return query;
        },
        order: async () => ({
          data: testState.catalogMissing ? [] : [workflow === "GOV_PROCEDURE"
            ? { id: "gov", code: "INDAGACION_PRELIMINAR", label: "Averiguación preliminar", display_order: 10 }
            : { id: "pet", code: "RECIBIDA_CATALOGO", label: "Recepción del catálogo", display_order: 10 }],
          error: null,
        }),
      };
      return query;
    },
  },
}));
vi.mock("@/lib/system-health", () => ({ logHealthEvent: vi.fn() }));
vi.mock("@/contexts/OrganizationContext", () => ({ useOrganization: () => ({ organization: null }) }));
vi.mock("@/hooks/useDisabledDocTypes", () => ({ useDisabledDocTypes: () => [] }));
vi.mock("@/hooks/use-create-work-item", () => ({
  useCreateWorkItem: () => ({ mutate: testState.createMatter, isPending: false }),
}));
vi.mock("@/hooks/use-radicado-lookup", () => ({
  useRadicadoLookup: () => ({ status: "idle", result: null, reset: testState.resetLookup }),
}));
vi.mock("@/components/documents/PostCreationDocumentPrompt", () => ({
  PostCreationDocumentPrompt: () => null,
}));
vi.mock("@/components/authorities/AuthoritySelector", () => ({
  AuthoritySelector: ({ label, freeTextName, onChange }) => (
    <input aria-label={label} value={freeTextName}
      onChange={(event) => onChange({ authorityId: null, freeTextName: event.target.value })} />
  ),
}));

import { CreateWorkItemWizard } from "./CreateWorkItemWizard";

function openWizard(defaultClientId: string | undefined = testState.existingClient.id) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <CreateWorkItemWizard open onOpenChange={vi.fn()} defaultClientId={defaultClientId} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("initial stage for catalog-governed matters", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.catalogMissing = false;
  });
  afterEach(cleanup);

  it.each([
    ["GOV_PROCEDURE", /^Vía Gubernativa/, "Averiguación preliminar", "INDAGACION_PRELIMINAR"],
    ["PETICION", /^Peticiones/, "Recepción del catálogo", "RECIBIDA_CATALOGO"],
  ])("submits the current catalog default for %s", async (workflow, button, label, code) => {
    openWizard();
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Etapa inicial" }).textContent).toContain(label));
    const authority = workflow === "GOV_PROCEDURE"
      ? screen.getByPlaceholderText(/Ej: Superintendencia/)
      : screen.getByLabelText("Entidad Destinataria");
    fireEvent.change(authority, { target: { value: "Entidad de ensayo" } });
    fireEvent.click(screen.getByRole("button", { name: "Siguiente" }));
    fireEvent.click(screen.getByRole("button", { name: "Crear Asunto" }));
    expect(testState.catalogFilters).toHaveBeenCalledWith("workflow_type", workflow);
    expect(testState.catalogFilters).toHaveBeenCalledWith("active", true);
    expect(testState.createMatter).toHaveBeenCalledWith(
      expect.objectContaining({ workflow_type: workflow, stage: code, client_id: testState.existingClient.id }),
      expect.any(Object),
    );
  });

  it("requires the current catalog before advancing and can recover by retrying", async () => {
    testState.catalogMissing = true;
    openWizard();
    fireEvent.click(screen.getByRole("button", { name: /^Vía Gubernativa/ }));
    fireEvent.change(screen.getByPlaceholderText(/Ej: Superintendencia/), { target: { value: "Entidad de ensayo" } });
    const retry = await screen.findByRole("button", { name: "Reintentar" });
    expect((screen.getByRole("button", { name: "Siguiente" }) as HTMLButtonElement).disabled).toBe(true);
    expect(testState.insertClient).not.toHaveBeenCalled();
    expect(testState.createMatter).not.toHaveBeenCalled();

    testState.catalogMissing = false;
    fireEvent.click(retry);
    await waitFor(() => expect((screen.getByRole("button", { name: "Siguiente" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByRole("combobox", { name: "Etapa inicial" }).textContent).toContain("Averiguación preliminar");
  });

  it("reuses a confirmed client when the matter creation is retried", async () => {
    openWizard();
    fireEvent.click(screen.getByRole("button", { name: /^Vía Gubernativa/ }));
    fireEvent.change(screen.getByPlaceholderText(/Ej: Superintendencia/), { target: { value: "Entidad de ensayo" } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Siguiente" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Siguiente" }));
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Nuevo Cliente" }), { button: 0, ctrlKey: false });
    fireEvent.change(screen.getByPlaceholderText("Nombre completo o razón social"), { target: { value: testState.newClient.name } });
    fireEvent.click(screen.getByRole("button", { name: "Crear Asunto" }));
    await waitFor(() => expect(testState.createMatter).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Cliente Existente" }).getAttribute("aria-selected")).toBe("true"));

    fireEvent.click(screen.getByRole("button", { name: "Crear Asunto" }));
    expect(testState.insertClient).toHaveBeenCalledTimes(1);
    expect(testState.createMatter).toHaveBeenCalledTimes(2);
    for (const [matter] of testState.createMatter.mock.calls) {
      expect(matter.client_id).toBe(testState.newClient.id);
      expect(matter.stage).toBe("INDAGACION_PRELIMINAR");
    }
  });
});
