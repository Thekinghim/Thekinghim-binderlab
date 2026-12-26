/**
 * Alla server actions i appen (grep '"use server"'), med vilka roller som får anropa dem
 * och ett anrop riktat mot organisationen A:s egna rader (id:n ur fixturen).
 *
 * `allowed` är rollerna i A som får göra ändringen enligt docs/miljoer.md och
 * menyns regler. Alla andra personer (andra roller, butiksanvändaren, en
 * utomstående, en inloggad utan medlemskap och en utloggad) ska nekas, och inget
 * i A får ändras.
 *
 * Anropen är "köksbänksobjekt": alla fält som någon action läser, med A:s id:n.
 * zod tar bort okända fält, så samma objekt passar de flesta actions. När en action
 * validerar före rollkontrollen ger `args` ett giltigt objekt.
 */

import type { Cast, PersonaName } from "./redteam-fas7-harness";

export interface ActionSpec {
  module: string;
  name: string;
  /** Roller i A som får anropa (positiv kontroll görs inte här). */
  allowed: PersonaName[];
  /** Läser bara (ändrar inget även när det lyckas). */
  readOnly?: boolean;
  args: (c: Cast) => unknown[];
}

const OP: PersonaName[] = ["owner", "admin"];
const FIELD: PersonaName[] = ["owner", "admin", "refiller"];
const MEMBERS: PersonaName[] = ["owner", "admin", "viewer", "refiller"];
const ECON: PersonaName[] = ["owner", "admin", "viewer"];

const NOW = new Date().toISOString();
const TODAY = NOW.slice(0, 10);

/** Formuläret "Ny produkt" (FormData med JSON och ev. fingeravtryck). */
function newProductForm(fingerprint?: string): FormData {
  const form = new FormData();
  form.set(
    "input",
    JSON.stringify({ name: "Rödteam", salePrice: "79", purchasePrice: "30", ownProduct: false }),
  );
  if (fingerprint) form.set("fingerprint", fingerprint);
  return form;
}

/** Formuläret "Redigera vara" (FormData med JSON och ev. fingeravtryck). */
function editGoodForm(fingerprint?: string): FormData {
  const form = new FormData();
  form.set("input", JSON.stringify({ goodId: 1, name: "Rödteam", salePrice: "79" }));
  if (fingerprint) form.set("fingerprint", fingerprint);
  return form;
}

/** Ett objekt med alla fält som någon action läser, med A:s id:n. */
export function sink(c: Cast, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const a = c.idsA;
  return {
    storeId: c.A.storeId,
    machineId: c.A.machineId,
    titleId: c.A.titleId,
    contractId: c.A.contractId,
    agreementId: c.A.agreementId,
    dataSourceId: c.A.dataSourceId,
    sourceMachineId: c.A.sourceMachineId,
    importId: c.A.importId,
    orderId: c.A.orderIds[0],
    recipientId: a.report_recipients,
    reportId: a.reports,
    membershipId: a.memberships,
    invitationId: a.invitations,
    alertId: a.alerts,
    supplierId: a.suppliers,
    purchaseOrderId: a.purchase_orders,
    releaseId: a.releases,
    experimentId: a.price_experiments,
    leadId: a.expansion_leads,
    goalId: a.goals,
    baselineId: a.baselines,
    fromTitleId: c.A.secondTitleId,
    intoTitleId: c.A.titleId,
    uploadId: a.import_uploads,
    name: "Rödteam",
    code: "RT-1",
    email: "rodteam@example.se",
    note: "rödteam",
    quantity: 1,
    fromWarehouse: false,
    activeFrom: "2025-02-01",
    validFrom: TODAY,
    from: TODAY,
    month: "2025-01",
    archived: true,
    active: false,
    role: "owner",
    key: "rt7:nyckel",
    fingerprint: "rt7",
    ...extra,
  };
}

const id = (table: string) => (c: Cast) => [sink(c, { id: c.idsA[table] })];

export const ACTIONS: ActionSpec[] = [
  // Att göra
  {
    module: "@/app/(app)/att-gora/actions",
    name: "dismissTodo",
    allowed: FIELD,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/att-gora/actions",
    name: "undoDismissTodo",
    allowed: FIELD,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/att-gora/actions",
    name: "registerRefill",
    allowed: FIELD,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/att-gora/actions",
    name: "mergeTitles",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // Att granska (Egen app): godkänn återbetalning eller ingen, bara ägare och admin.
  {
    module: "@/app/(app)/att-gora/actions",
    name: "decideKioskReview",
    allowed: OP,
    args: (c) => [
      {
        attemptId: c.idsA.kiosk_vend_attempts ?? "00000000-0000-4000-8000-0000000000c1",
        decision: "NO_REFUND",
        idempotencyKey: "rodteam-review-1",
      },
    ],
  },
  // Vem gör vad (managerpaket): ansvarig per automat och tilldelning i Att göra
  {
    module: "@/app/(app)/_team/actions",
    name: "setMachineResponsible",
    allowed: OP,
    args: (c) => [sink(c, { userId: "" })],
  },
  {
    module: "@/app/(app)/_team/actions",
    name: "assignTodo",
    allowed: FIELD,
    args: (c) => [sink(c, { key: `refill:${c.A.machineId}:${c.A.titleId}`, userId: "" })],
  },
  // Nya automater från Awish och guiden "Ny butik" (managerpaket 7): ägare och admin
  {
    module: "@/app/(app)/_nya-automater/actions",
    name: "connectNewMachine",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/_nya-automater/actions",
    name: "ignoreNewMachine",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/_nya-automater/actions",
    name: "unignoreNewMachine",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/_nya-automater/actions",
    name: "createStoreGuide",
    allowed: OP,
    args: () => [
      { store: { name: "Rödteam" }, terms: { preset: "split" }, machine: { kind: "new" } },
    ],
  },
  // Assistent: rådgivarens förslag (ägare och admin)
  {
    module: "@/app/(app)/assistent/actions",
    name: "setSuggestionStatus",
    allowed: OP,
    args: (c) => [sink(c, { id: "00000000-0000-4000-8000-000000000000", status: "done" })],
  },
  {
    module: "@/app/(app)/assistent/actions",
    name: "generateSuggestions",
    allowed: OP,
    args: () => [],
  },
  // Assistent v2: åtgärdsförslag (Bekräfta / Avbryt) och minnet (ägare och admin)
  {
    module: "@/app/(app)/assistent/actions",
    name: "confirmAssistantAction",
    allowed: OP,
    args: () => [{ id: "00000000-0000-4000-8000-000000000000", acknowledged: true }],
  },
  {
    module: "@/app/(app)/assistent/actions",
    name: "cancelAssistantAction",
    allowed: OP,
    args: () => [{ id: "00000000-0000-4000-8000-000000000000" }],
  },
  {
    module: "@/app/(app)/assistent/actions",
    name: "forgetAssistantMemory",
    allowed: OP,
    args: () => [{ id: "00000000-0000-4000-8000-000000000000" }],
  },
  {
    module: "@/app/(app)/assistent/actions",
    name: "updateAssistantMemory",
    allowed: OP,
    args: () => [{ id: "00000000-0000-4000-8000-000000000000", text: "Rödteam" }],
  },
  // Automater
  {
    module: "@/app/(app)/automater/actions",
    name: "createMachine",
    allowed: OP,
    args: (c) => [sink(c, { code: "RT-9" })],
  },
  {
    module: "@/app/(app)/automater/actions",
    name: "updateMachine",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/automater/actions",
    name: "moveMachine",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/automater/actions",
    name: "decommissionMachine",
    allowed: OP,
    args: (c) => [sink(c, { activeTo: TODAY })],
  },
  {
    module: "@/app/(app)/automater/actions",
    name: "reactivateMachine",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // V2 (G2): "Det var ett produktbyte" på Svinn, ägare och admin.
  {
    module: "@/app/(app)/automater/actions",
    name: "correctProductSwap",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId, titleId: c.A.titleId, quantity: 1 }],
  },
  // V2 (G2): automatens historik, alla roller, inga belopp.
  {
    module: "@/app/(app)/automater/actions",
    name: "machineHistory",
    allowed: MEMBERS,
    readOnly: true,
    args: (c) => [c.A.machineId],
  },
  {
    module: "@/app/(app)/automater/enhetsekonomi/actions",
    name: "saveInvestment",
    allowed: OP,
    args: id("machine_investments"),
  },
  // Avtal
  { module: "@/app/(app)/avtal/actions", name: "saveContract", allowed: OP, args: id("contracts") },
  {
    module: "@/app/(app)/avtal/actions",
    name: "archiveContract",
    allowed: OP,
    args: id("contracts"),
  },
  {
    module: "@/app/(app)/avtal/actions",
    name: "createContract",
    allowed: OP,
    args: (c) => [
      sink(c, { target: `store:${c.idsA.stores}`, validFrom: "2099-01-01", confirmHistory: true }),
    ],
  },
  {
    module: "@/app/(app)/avtal/actions",
    name: "setContractStatus",
    allowed: OP,
    args: (c) => [sink(c, { id: c.idsA.contracts, status: "sent" })],
  },
  // Butiker
  // Ny butik, sista steget: kontraktet (städrundan)
  {
    module: "@/app/(app)/butiker/ny/actions",
    name: "finishStoreGuide",
    allowed: OP,
    args: (c) => [
      {
        storeId: c.A.storeId,
        leadId: null,
        terms: { share: "50", base: "profit_after_costs", loss: "zero", vmbBeforeSplit: false },
      },
    ],
  },
  {
    module: "@/app/(app)/butiker/actions",
    name: "createStore",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/butiker/actions",
    name: "updateStore",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/butiker/actions",
    name: "setStoreArchived",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // "Visa detaljer i rapporten" för en butik (bara ägare och admin).
  {
    module: "@/app/(app)/butiker/actions",
    name: "setStoreReportDetails",
    allowed: OP,
    args: (c) => [sink(c, { details: true })],
  },
  // Avtalets form i butiksrapporten (bara ägare och admin).
  {
    module: "@/app/(app)/butiker/actions",
    name: "setStoreAgreementForm",
    allowed: OP,
    args: (c) => [sink(c, { form: "oral" })],
  },
  // Butikens strömtider (bara ägare och admin).
  {
    module: "@/app/(app)/butiker/actions",
    name: "setStorePowerHours",
    allowed: OP,
    args: (c) => [sink(c, { hours: { on: "10:00", off: "21:00" } })],
  },
  {
    module: "@/app/(app)/butiker/actions",
    name: "createAgreement",
    allowed: OP,
    args: (c) => [sink(c, { commission: "10", confirmHistory: true })],
  },
  {
    module: "@/app/(app)/butiker/actions",
    name: "updateAgreement",
    allowed: OP,
    args: (c) => [sink(c, { commission: "10", confirmHistory: true })],
  },
  {
    module: "@/app/(app)/butiker/actions",
    name: "createStoreRecipient",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/butiker/actions",
    name: "updateStoreRecipient",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/butiker/actions",
    name: "deleteStoreRecipient",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // Butiksägare (20261219000000_butiksagare.sql): bara ägare och admin.
  {
    module: "@/app/(app)/butiker/owner-actions",
    name: "createOwner",
    allowed: OP,
    args: (c) => [sink(c, { legalName: "Rödteam AB", orgNumber: "559900-1236" })],
  },
  {
    module: "@/app/(app)/butiker/owner-actions",
    name: "updateOwner",
    allowed: OP,
    args: (c) => [
      sink(c, {
        ownerId: c.idsA.store_owners ?? c.A.storeId,
        legalName: "Rödteam AB",
        orgNumber: "559900-1236",
      }),
    ],
  },
  {
    module: "@/app/(app)/butiker/owner-actions",
    name: "setOwnerArchived",
    allowed: OP,
    args: (c) => [sink(c, { ownerId: c.idsA.store_owners ?? c.A.storeId, archived: true })],
  },
  {
    module: "@/app/(app)/butiker/owner-actions",
    name: "setStoreOwner",
    allowed: OP,
    args: (c) => [sink(c, { ownerId: "" })],
  },
  // Datakällor
  {
    module: "@/app/(app)/datakallor/actions",
    name: "createDataSource",
    allowed: OP,
    args: (c) => [sink(c, { provider: "awish_csv" })],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "updateDataSource",
    allowed: OP,
    args: (c) => [sink(c, { id: c.A.dataSourceId })],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "mapSourceMachine",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "startUpload",
    allowed: OP,
    args: (c) => [sink(c, { fileName: "a.csv", size: 10, sha256: "0".repeat(64) })],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "previewUpload",
    allowed: OP,
    readOnly: true,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "commitUpload",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "discardUpload",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // Datakällor → Awish (gRPC-API): uppgifterna i Vault, test och synk.
  {
    module: "@/app/(app)/datakallor/actions",
    name: "saveAwishCredentials",
    allowed: OP,
    args: (c) => [
      sink(c, { appId: "rodteam-app", appSecret: "rodteam-secret", appKey: "rodteam-key" }),
    ],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "testAwishConnection",
    allowed: OP,
    readOnly: true,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "syncAwishNow",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // Datakällor → Awish webbpanel: inloggning i Vault, test och push på/av.
  {
    module: "@/app/(app)/datakallor/actions",
    name: "saveAwishWebCredentials",
    allowed: OP,
    args: (c) => [sink(c, { email: "rodteam@example.com", password: "rodteam-losen" })],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "testAwishWebLogin",
    allowed: OP,
    readOnly: true,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "previewAwishPush",
    allowed: OP,
    readOnly: true,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "pushAwishNow",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/datakallor/actions",
    name: "setAwishWebPush",
    allowed: OP,
    args: () => [false],
  },
  // Datakällor → Nayax (kortläsaren): fil, token för Lynx API i Vault, test och hämta nu.
  {
    module: "@/app/(app)/datakallor/nayax-actions",
    name: "uploadNayaxFile",
    allowed: OP,
    args: () => {
      const form = new FormData();
      form.set(
        "file",
        new File(
          [
            "Transaction ID,Machine ID,Settlement Value,Machine Authorization Time\n1,942001,79,2026-12-04 14:00\n",
          ],
          "nayax.csv",
          { type: "text/csv" },
        ),
      );
      return [form];
    },
  },
  {
    module: "@/app/(app)/datakallor/nayax-actions",
    name: "saveNayaxToken",
    allowed: OP,
    args: () => [{ token: "rodteam-lynx-token-0123456789" }],
  },
  {
    module: "@/app/(app)/datakallor/nayax-actions",
    name: "testNayaxConnection",
    allowed: OP,
    readOnly: true,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/nayax-actions",
    name: "pollNayaxNow",
    allowed: OP,
    args: () => [],
  },
  // Nayax-inloggning (automatiskt): användarnamn och lösenord i Vault, test, stoppa, ta bort.
  // Användarnamnet har en radbrytning: rollkontrollen kommer före valideringen, och den
  // utomstående (ägare i B) nekas av valideringen, så att inget anrop går till Nayax.
  {
    module: "@/app/(app)/datakallor/nayax-actions",
    name: "saveAndTestNayaxLogin",
    allowed: OP,
    args: () => [{ username: "rod\nteam", password: "rodteam-losen" }],
  },
  {
    module: "@/app/(app)/datakallor/nayax-actions",
    name: "testNayaxLogin",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/nayax-actions",
    name: "stopNayaxLogin",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/nayax-actions",
    name: "deleteNayaxLogin",
    allowed: OP,
    args: () => [],
  },
  // Datakällor → Vndy: token i Vault, test och hämta nu (bara GET mot en stängd port i
  // testerna), och koppling av en vara till en titel.
  {
    module: "@/app/(app)/datakallor/vndy-actions",
    name: "saveVndyToken",
    allowed: OP,
    args: () => [{ token: "vndy_rodteam0123456789abcdef" }],
  },
  {
    module: "@/app/(app)/datakallor/vndy-actions",
    name: "testVndyConnection",
    allowed: OP,
    readOnly: true,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/vndy-actions",
    name: "pollVndyNow",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/vndy-actions",
    name: "mapVndyProduct",
    allowed: OP,
    args: (c) => [{ productId: "prod_rodteam", titleId: c.A.titleId }],
  },
  // "Försök igen" för antalen till Vndy (bara GET/PUT mot en stängd port i testerna).
  {
    module: "@/app/(app)/datakallor/vndy-actions",
    name: "retryVndyPush",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId }],
  },
  // Datakällor → Egen app: kopplingskod, bekräftelse, spärr och kortets data (ägare, admin).
  // Widgeten (Inställningar → Widget): bara ägare och admin, egna nycklar.
  {
    module: "@/app/(app)/installningar/widget/actions",
    name: "createWidgetToken",
    allowed: OP,
    args: () => [{ label: "Test" }],
  },
  {
    module: "@/app/(app)/installningar/widget/actions",
    name: "revokeWidgetToken",
    allowed: OP,
    args: () => [{ id: "00000000-0000-4000-8000-0000000000b1" }],
  },
  {
    module: "@/app/(app)/installningar/widget/actions",
    name: "loadWidgetTokensAction",
    allowed: OP,
    readOnly: true,
    args: () => [],
  },
  // "Var är vi" (/plats): bara ägare och admin, egen plats.
  {
    module: "@/app/(app)/plats/actions",
    name: "startSharing",
    allowed: OP,
    args: () => [{ consent: true }],
  },
  {
    module: "@/app/(app)/plats/actions",
    name: "stopSharing",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/plats/actions",
    name: "loadPlatsAction",
    allowed: OP,
    readOnly: true,
    args: () => [],
  },
  {
    module: "@/app/(app)/plats/actions",
    name: "reportLocation",
    allowed: OP,
    args: () => [
      { lat: 57.7, lng: 11.97, accuracy: 10, heading: null, speed: null, at: Date.now() },
    ],
  },
  {
    module: "@/app/(app)/plats/actions",
    name: "createShortcutKey",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/kiosk-actions",
    name: "createPairingCode",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId }],
  },
  {
    module: "@/app/(app)/datakallor/kiosk-actions",
    name: "confirmKioskDevice",
    allowed: OP,
    args: () => [{ deviceId: "00000000-0000-4000-8000-0000000000a1", keyCode: "ABC123" }],
  },
  {
    module: "@/app/(app)/datakallor/kiosk-actions",
    name: "revokeKioskDevice",
    allowed: OP,
    args: () => [{ deviceId: "00000000-0000-4000-8000-0000000000a1", typed: "X" }],
  },
  {
    module: "@/app/(app)/datakallor/kiosk-actions",
    name: "loadKioskPanelAction",
    allowed: OP,
    readOnly: true,
    args: () => [],
  },
  // Om Awish krånglar → "Testa reservvägen": läser facken via webbpanelen, sparar bara hälsan.
  {
    module: "@/app/(app)/datakallor/actions",
    name: "testAwishFallback",
    allowed: OP,
    args: () => [],
  },
  // Inköpspriser → Ny produkt: skapar varor och byter vara i fack i Awish (ägare och admin).
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/actions",
    name: "previewNewProduct",
    allowed: OP,
    readOnly: true,
    args: () => [newProductForm()],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/actions",
    name: "createNewProduct",
    allowed: OP,
    args: () => [newProductForm("0123456789abcdef0123456789abcdef")],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/actions",
    name: "loadSlotChoices",
    allowed: OP,
    readOnly: true,
    args: (c) => [c.A.machineId],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/actions",
    name: "previewSlotChange",
    allowed: OP,
    readOnly: true,
    args: (c) => [{ machineId: c.A.machineId, productId: 1, goodId: 1, count: 1 }],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/actions",
    name: "applySlotChange",
    allowed: OP,
    args: (c) => [
      {
        machineId: c.A.machineId,
        productId: 1,
        goodId: 1,
        count: 1,
        fingerprint: "0123456789abcdef0123456789abcdef",
        confirmed: true,
      },
    ],
  },
  // Inköpspriser → Varor i Awish: redigera en vara i Awish och koppla den (ägare och admin).
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/actions",
    name: "previewEditGood",
    allowed: OP,
    readOnly: true,
    args: () => [editGoodForm()],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/actions",
    name: "saveEditGood",
    allowed: OP,
    args: () => [editGoodForm("0123456789abcdef0123456789abcdef")],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/actions",
    name: "linkGoodToTitle",
    allowed: OP,
    args: (c) => [{ goodId: 1, titleId: c.A.titleId }],
  },
  // Drift
  {
    module: "@/app/(app)/drift/actions",
    name: "acknowledgeAlert",
    allowed: OP,
    args: (c) => [c.idsA.alerts],
  },
  // Notiser i mobilen (managerpaket 8): var och en sin egen rad
  {
    module: "@/app/(app)/drift/larm/notice-actions",
    name: "saveNotices",
    allowed: MEMBERS,
    args: () => [{ on: true }],
  },
  {
    module: "@/app/(app)/drift/larm/notice-actions",
    name: "sendTestNotice",
    allowed: MEMBERS,
    args: () => [],
  },
  // Veckosammanfattningen (måndagens notis): bara ägare och admin, var och en sin knapp
  {
    module: "@/server/actions/weekly-summary",
    name: "loadWeeklySummarySetting",
    allowed: OP,
    readOnly: true,
    args: () => [],
  },
  {
    module: "@/server/actions/weekly-summary",
    name: "saveWeeklySummarySetting",
    allowed: OP,
    args: () => [{ on: true }],
  },
  // Vyknappen Före andel / Efter andel (Visa butikernas andel), sparad på personen: ägare,
  // admin och läsare (samma som knappen på Lönsamhet), var och en sitt eget val.
  {
    module: "@/server/actions/store-share",
    name: "saveStoreShareView",
    allowed: ECON,
    args: () => [{ on: true }],
  },
  // Notis vid varje försäljning: ägare, admin och läsare (de som får läsa orderna), var och en
  // sin knapp. Påfyllaren, butiksanvändaren och utomstående nekas.
  {
    module: "@/server/actions/sale-push",
    name: "loadSalePushSetting",
    allowed: ECON,
    readOnly: true,
    args: () => [],
  },
  {
    module: "@/server/actions/sale-push",
    name: "saveSalePushSetting",
    allowed: ECON,
    args: () => [{ on: true }],
  },
  // Ångra en påfyllning (städrundan): bara egna, inom 30 minuter
  {
    module: "@/app/(app)/drift/actions",
    name: "undoRefills",
    allowed: FIELD,
    args: () => [[crypto.randomUUID()]],
  },
  // Påfyllare i butiken på automatens sida (bara ägare och admin)
  {
    module: "@/app/(app)/automater/[automat]/staff-actions",
    name: "createStaffAction",
    allowed: OP,
    args: (c) => [{ name: "Rödteam", phone: "0701234500", machineIds: [c.A.machineId] }],
  },
  {
    module: "@/app/(app)/automater/[automat]/staff-actions",
    name: "resetStaffPinAction",
    allowed: OP,
    args: () => [crypto.randomUUID()],
  },
  {
    module: "@/app/(app)/automater/[automat]/staff-actions",
    name: "rotateStaffQrAction",
    allowed: OP,
    args: () => [crypto.randomUUID()],
  },
  {
    module: "@/app/(app)/automater/[automat]/staff-actions",
    name: "setStaffDisabledAction",
    allowed: OP,
    args: () => [crypto.randomUUID(), true],
  },
  {
    module: "@/app/(app)/automater/[automat]/staff-actions",
    name: "setStaffMachinesAction",
    allowed: OP,
    args: (c) => [crypto.randomUUID(), [c.A.machineId]],
  },
  // Styrning (Egen app): fack, priser, version, stopp och prisvakt bara för ägare och admin;
  // antal (påfyllning, inventering, svinn) också för påfyllaren.
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "saveKioskSlotsAction",
    allowed: OP,
    args: (c) => [
      {
        machineId: c.A.machineId,
        rows: [
          {
            slotId: "00000000-0000-4000-8000-0000000000b1",
            titleId: c.A.titleId,
            priceOre: 100,
            capacity: 10,
            hidden: false,
          },
        ],
      },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "uploadSlotImageAction",
    allowed: OP,
    args: (c) => {
      const form = new FormData();
      form.set("titleId", c.A.titleId);
      form.set(
        "image",
        new File(
          [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])],
          "fack.png",
          { type: "image/png" },
        ),
      );
      return [form];
    },
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "addKioskSlotAction",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId, code: "Z9", motorAddr: 9, motorSlot: 9 }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "archiveKioskSlotAction",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId, slotId: "00000000-0000-4000-8000-0000000000b1" }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "previewPublishAction",
    allowed: OP,
    readOnly: true,
    args: (c) => [c.A.machineId],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "publishKioskAction",
    allowed: OP,
    args: (c) => [
      c.A.machineId,
      { fingerprint: "0".repeat(64), idempotencyKey: "rodteam-publish-1" },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "stopMachineAction",
    allowed: OP,
    args: (c) => [
      {
        machineId: c.A.machineId,
        typed: "X",
        reason: "Rödteam stopp",
        idempotencyKey: "rodteam-stop-1",
      },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "startMachineAction",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId, idempotencyKey: "rodteam-start-1" }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "stopSlotAction",
    allowed: OP,
    args: (c) => [
      {
        machineId: c.A.machineId,
        slotId: "00000000-0000-4000-8000-0000000000b1",
        idempotencyKey: "rodteam-stopslot-1",
      },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "startSlotAction",
    allowed: OP,
    args: (c) => [
      {
        machineId: c.A.machineId,
        slotId: "00000000-0000-4000-8000-0000000000b1",
        idempotencyKey: "rodteam-startslot-1",
      },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "stockCommandAction",
    allowed: FIELD,
    args: (c) => [
      {
        machineId: c.A.machineId,
        slotId: "00000000-0000-4000-8000-0000000000b1",
        kind: "count",
        quantity: 1,
        idempotencyKey: "rodteam-cmd-1",
      },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "acceptKioskPriceAction",
    allowed: OP,
    args: (c) => [
      { machineId: c.A.machineId, slotCode: "A1", titleId: c.A.titleId, priceOre: 100 },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "startKioskOrdersAction",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId, typed: "X" }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "retryParkedEventsAction",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId }],
  },
  // Fjärrstyrning (Egen app): bara ägare och admin skapar och avbryter kommandon.
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "deviceCommandAction",
    allowed: OP,
    args: (c) => [
      {
        machineId: c.A.machineId,
        command: { kind: "sync_now" },
        idempotencyKey: "rodteam-fjarr-1",
      },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styrning/actions",
    name: "cancelDeviceCommandAction",
    allowed: OP,
    args: (c) => [
      {
        machineId: c.A.machineId,
        commandId: c.idsA.kiosk_device_commands ?? "00000000-0000-4000-8000-0000000000c1",
      },
    ],
  },
  // Appversioner (Egen app, OTA): ladda upp, spara, godkänn, avbryt och återuppta bara för ägare och admin.
  {
    module: "@/app/(app)/automater/appversioner/actions",
    name: "prepareApkUploadAction",
    allowed: OP,
    readOnly: true,
    args: () => [],
  },
  {
    module: "@/app/(app)/automater/appversioner/actions",
    name: "createReleaseAction",
    allowed: OP,
    args: (c) => [{ storagePath: `${c.A.orgId}/00000000-0000-4000-8000-0000000000d1.apk` }],
  },
  {
    module: "@/app/(app)/automater/appversioner/actions",
    name: "approveReleaseAction",
    allowed: OP,
    args: (c) => [
      {
        releaseId: c.idsA.kiosk_app_releases ?? "00000000-0000-4000-8000-0000000000d2",
        machineId: c.A.machineId,
        idempotencyKey: "rodteam-ota-1",
      },
    ],
  },
  {
    module: "@/app/(app)/automater/appversioner/actions",
    name: "cancelRolloutAction",
    allowed: OP,
    args: (c) => [
      { rolloutId: c.idsA.kiosk_app_rollouts ?? "00000000-0000-4000-8000-0000000000d3" },
    ],
  },
  {
    module: "@/app/(app)/automater/appversioner/actions",
    name: "resumeReleaseAction",
    allowed: OP,
    args: (c) => [
      { releaseId: c.idsA.kiosk_app_releases ?? "00000000-0000-4000-8000-0000000000d2" },
    ],
  },
  // Tema (Egen app): spara, packbild och skicka bara för ägare och admin.
  {
    module: "@/app/(app)/automater/[automat]/tema/actions",
    name: "saveKioskThemeAction",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId, theme: {}, idempotencyKey: "rodteam-tema-1" }],
  },
  {
    module: "@/app/(app)/automater/[automat]/tema/actions",
    name: "uploadKioskPackImageAction",
    allowed: OP,
    args: (c) => {
      const form = new FormData();
      form.set("titleId", c.A.titleId);
      form.set(
        "image",
        new File(
          [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])],
          "pack.png",
          { type: "image/png" },
        ),
      );
      return [form];
    },
  },
  {
    module: "@/app/(app)/automater/[automat]/tema/actions",
    name: "previewThemePublishAction",
    allowed: OP,
    readOnly: true,
    args: (c) => [c.A.machineId],
  },
  {
    module: "@/app/(app)/automater/[automat]/tema/actions",
    name: "publishThemeAction",
    allowed: OP,
    args: (c) => [
      c.A.machineId,
      { fingerprint: "0".repeat(64), idempotencyKey: "rodteam-tema-publish-1" },
    ],
  },
  // Vndy-fack: kapacitet och räknestatus (ägare, admin, påfyllare)
  {
    module: "@/app/(app)/automater/[automat]/fack-actions",
    name: "saveLaneSettings",
    allowed: FIELD,
    args: (c) => [{ machineId: c.A.machineId, lanes: [{ slotNo: 1, capacity: 11 }] }],
  },
  // Prisvakten: "OK, avsiktligt" för priset i ett Vndy-fack (ägare, admin)
  {
    module: "@/app/(app)/automater/[automat]/fack-actions",
    name: "acceptLanePrice",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId, slotNo: 1, productId: "prod_x", priceOre: 100 }],
  },
  // Priser i Vndy: förhandsvisning och "Skicka till Vndy" (ägare, admin)
  {
    module: "@/app/(app)/automater/[automat]/fack-actions",
    name: "previewVndyPrice",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId, productId: "prod_x", price: "99" }],
  },
  {
    module: "@/app/(app)/automater/[automat]/fack-actions",
    name: "saveVndyPrice",
    allowed: OP,
    args: (c) => [
      { machineId: c.A.machineId, productId: "prod_x", price: "99", fingerprint: "0".repeat(32) },
    ],
  },
  // Uppdatera i Fyll på: läser facken i Awish nu (spärr per organisation)
  {
    module: "@/app/fyll-pa/actions",
    name: "refreshFill",
    allowed: FIELD,
    args: () => [],
  },
  {
    module: "@/app/(app)/drift/actions",
    name: "removePushDevice",
    allowed: MEMBERS,
    args: (c) => [c.idsA.push_subscriptions],
  },
  {
    module: "@/app/(app)/drift/actions",
    name: "syncRefills",
    allowed: FIELD,
    args: (c) => [
      [
        {
          clientId: crypto.randomUUID(),
          machineId: c.A.machineId,
          titleId: c.A.titleId,
          quantity: 1,
          fromWarehouse: false,
          occurredAt: NOW,
        },
      ],
    ],
  },
  // Sändningen till Awish efter Klar (batch 1): bara automater i den aktiva organisationen
  {
    module: "@/app/(app)/drift/actions",
    name: "pushRefillsToAwish",
    allowed: FIELD,
    args: (c) => [[c.A.machineId]],
  },
  // Effekt
  {
    module: "@/app/(app)/effekt/actions",
    name: "saveBaseline",
    allowed: OP,
    args: id("baselines"),
  },
  {
    module: "@/app/(app)/effekt/actions",
    name: "deleteBaseline",
    allowed: OP,
    args: id("baselines"),
  },
  {
    module: "@/app/(app)/effekt/actions",
    name: "saveMeasurement",
    allowed: OP,
    args: id("effect_measurements"),
  },
  {
    module: "@/app/(app)/effekt/actions",
    name: "deleteMeasurement",
    allowed: OP,
    args: id("effect_measurements"),
  },
  {
    module: "@/app/(app)/effekt/actions",
    name: "saveEffectSettings",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // Ekonomi
  {
    module: "@/app/(app)/ekonomi/actions",
    name: "reviewDeviation",
    allowed: OP,
    args: (c) => [sink(c, { start: "2025-01-01", end: "2025-01-31", action: "investigated" })],
  },
  {
    module: "@/app/(app)/ekonomi/actions",
    name: "deliverVouchers",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/ekonomi/actions",
    name: "archivePayout",
    allowed: OP,
    args: id("payouts"),
  },
  {
    module: "@/app/(app)/ekonomi/actions",
    name: "saveFixedCost",
    allowed: OP,
    args: id("fixed_costs"),
  },
  {
    module: "@/app/(app)/ekonomi/actions",
    name: "archiveFixedCost",
    allowed: OP,
    args: id("fixed_costs"),
  },
  // Pengar → Utbetalningar (bara ägare och admin)
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "registerPayout",
    allowed: OP,
    args: () => [{ paidOn: TODAY, amountOre: 10_000, period: null }],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "uploadPayoutReport",
    allowed: OP,
    args: (c) => {
      const form = new FormData();
      form.set("file", new File(["Belopp\n100,00\n"], "nayax.csv", { type: "text/csv" }));
      void c;
      return [form];
    },
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "applyColumnMapping",
    allowed: OP,
    args: (c) => [c.idsA.payout_drafts, { amount: "Belopp" }, true],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "confirmDraft",
    allowed: OP,
    args: (c) => [c.idsA.payout_drafts, { paidOn: TODAY, amountOre: 10_000 }],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "discardDraft",
    allowed: OP,
    args: (c) => [c.idsA.payout_drafts],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "expectedForPeriod",
    allowed: OP,
    readOnly: true,
    args: () => [{ start: "2025-03-01", end: "2025-03-31" }],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "markPaid",
    allowed: OP,
    args: (c) => [{ lineIds: [c.idsA.payout_allocation_lines], paidOn: TODAY }],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "undoPaid",
    allowed: OP,
    args: (c) => [[`r:${c.idsA.recipient_payments}`]],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "savePartnerAgreement",
    allowed: OP,
    args: () => [
      {
        partnerName: "Rödteam",
        reimburseCost: true,
        profitSharePercent: 10,
        validFrom: "2099-01-01",
      },
    ],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "removePartnerAgreement",
    allowed: OP,
    args: (c) => [c.idsA.partner_agreements],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "addPartnerAdvance",
    allowed: OP,
    args: () => [{ kind: "outlay", title: "Rödteam", amountOre: 100, happenedOn: "2025-03-03" }],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "payPartnerAdvance",
    allowed: OP,
    args: (c) => [{ id: c.idsA.partner_advances, amountOre: 100, paidOn: "2025-03-03" }],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "undoPartnerAdvancePayment",
    allowed: OP,
    args: (c) => [{ id: c.idsA.partner_advances, amountOre: 100 }],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "removePartnerAdvance",
    allowed: OP,
    args: (c) => [c.idsA.partner_advances],
  },
  {
    module: "@/app/(app)/pengar/utbetalningar/actions",
    name: "savePayoutOptions",
    allowed: OP,
    args: () => [{ vatReserveMode: "none", reminderDays: 1 }],
  },
  // Ekonomi → Bokföring (månadspaket, ingen automatisk bokföring)
  {
    module: "@/app/(app)/ekonomi/bokforing-actions",
    name: "saveBokforingSettings",
    allowed: OP,
    args: (c) => [
      sink(c, {
        plan: {
          settlement: "1580",
          sales: "3000",
          sales_vmb: "3211",
          vat_vmb: "2616",
          card_fees: "6040",
          store_share: "6090",
          rent: "5010",
          store_payable: "2990",
        },
        series: "A",
        orgNumber: "",
        purchaseBasis: "cost_of_goods",
        openingCarryOre: 0,
      }),
    ],
  },
  {
    module: "@/app/(app)/ekonomi/bokforing-actions",
    name: "setBokforingVmb",
    allowed: OP,
    args: () => [{ enabled: false }],
  },
  {
    module: "@/app/(app)/ekonomi/bokforing-actions",
    name: "saveSieMail",
    allowed: OP,
    args: () => [{ to: "", fromMonth: null }],
  },
  {
    module: "@/app/(app)/ekonomi/bokforing-actions",
    name: "sendSieNow",
    allowed: OP,
    args: () => [{ month: "2025-03" }],
  },
  {
    module: "@/app/(app)/ekonomi/bokforing-actions",
    name: "setMonthSent",
    allowed: OP,
    args: (c) => [sink(c, { month: "2025-03", sent: true })],
  },
  {
    module: "@/app/(app)/ekonomi/bokforing-actions",
    name: "uploadReceipts",
    allowed: OP,
    args: () => {
      const form = new FormData();
      form.set("month", "2025-03");
      form.append("file", new File([new TextEncoder().encode("%PDF-1.4\n")], "k.pdf"));
      return [form];
    },
  },
  {
    module: "@/app/(app)/ekonomi/bokforing-actions",
    name: "archiveReceipt",
    allowed: OP,
    args: id("bookkeeping_receipts"),
  },
  // Expansion
  {
    module: "@/app/(app)/expansion/actions",
    name: "saveStoreProfile",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/expansion/actions",
    name: "saveLead",
    allowed: OP,
    args: id("expansion_leads"),
  },
  {
    module: "@/app/(app)/expansion/actions",
    name: "setLeadStage",
    allowed: OP,
    args: id("expansion_leads"),
  },
  {
    module: "@/app/(app)/expansion/actions",
    name: "setLeadArchived",
    allowed: OP,
    args: id("expansion_leads"),
  },
  {
    module: "@/app/(app)/expansion/actions",
    name: "deleteLead",
    allowed: OP,
    args: id("expansion_leads"),
  },
  { module: "@/app/(app)/expansion/actions", name: "saveGoal", allowed: OP, args: id("goals") },
  {
    module: "@/app/(app)/expansion/actions",
    name: "saveGrowthPlan",
    allowed: OP,
    args: () => [{ targetMachines: "25", people: "2", hoursPerPersonWeek: "10" }],
  },
  { module: "@/app/(app)/expansion/actions", name: "deleteGoal", allowed: OP, args: id("goals") },
  // Inköpspriser
  {
    module: "@/app/(app)/inkopspriser/actions",
    name: "addPurchasePrice",
    allowed: OP,
    args: (c) => [sink(c, { unitCostOre: 1, validFrom: "2025-06-01" })],
  },
  {
    module: "@/app/(app)/inkopspriser/actions",
    name: "correctPurchasePrice",
    allowed: OP,
    args: (c) => [sink(c, { unitCostOre: 1 })],
  },
  {
    module: "@/app/(app)/inkopspriser/actions",
    name: "previewPriceSplit",
    allowed: OP,
    readOnly: true,
    args: (c) => [{ titleId: c.A.titleId, unitCostOre: 100, query: "" }],
  },
  // Egen produkt (städrundan)
  {
    module: "@/app/(app)/inkopspriser/actions",
    name: "setOwnProduct",
    allowed: OP,
    args: (c) => [{ titleId: c.A.titleId, ownProduct: true }],
  },
  // Pris mot kund (bara visning, 20261216000000_kundpris.sql)
  {
    module: "@/app/(app)/inkopspriser/actions",
    name: "setCustomerPrice",
    allowed: OP,
    args: (c) => [{ titleId: c.A.titleId, customerPriceOre: 14500 }],
  },
  // Målandel för butikerna (20270103000100_malandel.sql): ägare och admin
  {
    module: "@/app/(app)/inkopspriser/actions",
    name: "saveStoreTarget",
    allowed: OP,
    args: () => [{ enabled: true, targetBp: 3333 }],
  },
  {
    module: "@/app/(app)/inkopspriser/actions",
    name: "recomputeStoreTarget",
    allowed: OP,
    args: () => [],
  },
  // Inkorg
  {
    module: "@/app/(app)/inkorg/actions",
    name: "saveIncident",
    allowed: OP,
    args: id("incidents"),
  },
  {
    module: "@/app/(app)/inkorg/actions",
    name: "findOrders",
    allowed: OP,
    readOnly: true,
    args: (c) => [c.A.machineId, "2025-03-01T12:00"],
  },
  // Inställningar
  {
    module: "@/app/(app)/installningar/_actions/settings",
    name: "updateSettings",
    allowed: OP,
    args: () => [{ cardFeeBp: 999, vatRateBp: 2500, fiscalYearStartMonth: 1 }],
  },
  {
    module: "@/app/(app)/installningar/_actions/settings",
    name: "updateCompanyDetails",
    allowed: OP,
    args: () => [
      {
        companyName: "Rödteam AB",
        orgNumber: "559000-0000",
        companyAddress: "Rödgatan 1",
        contactName: "Rödteam",
        contactEmail: "rodteam@example.se",
        contactPhone: "070-000 00 00",
      },
    ],
  },
  {
    module: "@/app/(app)/installningar/_actions/settings",
    name: "saveOwnerShares",
    allowed: ["owner"],
    args: () => [{ validFrom: "2025-06-01", shares: [{ holderName: "Rödteam", shareBp: 10000 }] }],
  },
  // Daglig kontroll (Inställningar → Kontroll): kör kontrollen (läser, sparar resultatet).
  {
    module: "@/app/(app)/installningar/kontroll/actions",
    name: "runSelfCheckNow",
    allowed: OP,
    args: () => [],
  },
  // Plattformen (abonnemang): bara plattformsoperatörer, ingen roll i A (test/db/abonnemang.test.ts).
  {
    module: "@/app/plattform/actions",
    name: "savePlan",
    allowed: [],
    args: (c) => [
      {
        organizationId: c.A.orgId,
        effectiveFrom: TODAY,
        status: "active",
        price: "0",
        currency: "SEK",
        trialEndsOn: "",
        countryCode: "SE",
        vatNumber: "",
        note: "Rödteam",
      },
    ],
  },
  {
    module: "@/app/(app)/installningar/anvandare/actions",
    name: "inviteMember",
    allowed: OP,
    args: () => [{ email: "ny-rodteam@example.se", role: "viewer" }],
  },
  {
    module: "@/app/(app)/installningar/anvandare/actions",
    name: "changeMemberRole",
    allowed: OP,
    args: (c) => [sink(c, { role: "viewer" })],
  },
  {
    module: "@/app/(app)/installningar/anvandare/actions",
    name: "removeMember",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/installningar/anvandare/actions",
    name: "revokeInvitation",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/installningar/anvandare/actions",
    name: "resendInvitation",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // Inställningar → Användare: Enkel vy och språk per medlem och inbjudan.
  {
    module: "@/app/(app)/installningar/anvandare/actions",
    name: "setMemberViewMode",
    allowed: OP,
    args: (c) => [sink(c, { viewMode: "simple" })],
  },
  {
    module: "@/app/(app)/installningar/anvandare/actions",
    name: "setMemberLocale",
    allowed: OP,
    args: (c) => [sink(c, { locale: "en" })],
  },
  {
    module: "@/app/(app)/installningar/anvandare/actions",
    name: "setInvitationOptions",
    allowed: OP,
    args: (c) => [sink(c, { viewMode: "simple", locale: "en" })],
  },
  // Inställningar → Demo för kunder: bara ägaren i en riktig organisation.
  {
    module: "@/app/(app)/installningar/_actions/demo",
    name: "createCustomerDemo",
    allowed: ["owner"],
    args: () => [{ email: "kund-rodteam@example.se" }],
  },
  ...(
    [
      "continueCustomerDemo",
      "resendCustomerDemoInvite",
      "resetCustomerDemo",
      "deleteCustomerDemo",
    ] as const
  ).map((name): ActionSpec => ({
    module: "@/app/(app)/installningar/_actions/demo",
    name,
    allowed: ["owner"],
    args: () => [{ demoId: "00000000-0000-4000-8000-000000000000" }],
  })),
  // Lager
  {
    module: "@/app/(app)/lager/actions",
    name: "registerRefill",
    allowed: FIELD,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/lager/actions",
    name: "registerCount",
    allowed: FIELD,
    args: (c) => [sink(c, { counted: 1, locationId: c.A.machineLocationId })],
  },
  {
    module: "@/app/(app)/lager/actions",
    name: "registerWaste",
    allowed: FIELD,
    args: (c) => [sink(c, { quantity: 1, note: "Rödteam" })],
  },
  {
    module: "@/app/(app)/lager/actions",
    name: "setSlotAlert",
    allowed: OP,
    args: (c) => [sink(c, { alertAtUnits: 3 })],
  },
  // Vårt lager
  {
    module: "@/app/(app)/vart-lager/actions",
    name: "setHomeCount",
    allowed: OP,
    args: (c) => [sink(c, { counted: 7 })],
  },
  {
    module: "@/app/(app)/vart-lager/actions",
    name: "addReceipt",
    allowed: OP,
    args: (c) => [sink(c, { quantity: 2 })],
  },
  // Vårt lager: flera lager (Hemma, Kontoret …)
  {
    module: "@/app/(app)/vart-lager/actions",
    name: "moveStock",
    allowed: OP,
    args: (c) => [sink(c, { from: c.A.centralLocationId, to: c.A.machineLocationId, quantity: 1 })],
  },
  {
    module: "@/app/(app)/vart-lager/actions",
    name: "undoMove",
    allowed: OP,
    args: (c) => [sink(c, { transferId: c.A.centralLocationId })],
  },
  {
    module: "@/app/(app)/vart-lager/actions",
    name: "createPlace",
    allowed: OP,
    args: (c) => [sink(c, { name: "Rödteamets lager" })],
  },
  {
    module: "@/app/(app)/vart-lager/actions",
    name: "renamePlace",
    allowed: OP,
    args: (c) => [sink(c, { id: c.A.centralLocationId, name: "Rödteam" })],
  },
  {
    module: "@/app/(app)/vart-lager/actions",
    name: "archivePlace",
    allowed: OP,
    args: (c) => [sink(c, { id: c.A.centralLocationId, archived: true })],
  },
  {
    module: "@/app/(app)/vart-lager/actions",
    name: "setRefillSource",
    allowed: OP,
    args: (c) => [{ machineId: c.A.machineId, placeId: c.A.centralLocationId }],
  },
  // Vårt lager → Inventering (20261121000000_inventering.sql): räkna ett helt lager.
  {
    module: "@/app/(app)/vart-lager/inventering/actions",
    name: "saveStockCount",
    allowed: OP,
    args: (c) => [
      {
        clientId: "00000000-0000-4000-8000-000000000078",
        placeId: c.A.centralLocationId,
        lines: [{ titleId: c.A.titleId, counted: 3 }],
      },
    ],
  },
  // Vårt lager → Mystery packs (20261115000000_mystery_packs.sql): innehållet och
  // inköpspriset ägare och admin, packa och ångra även påfyllaren.
  {
    module: "@/app/(app)/vart-lager/mystery/actions",
    name: "saveMysteryRecipe",
    allowed: OP,
    args: (c) => [
      sink(c, { batchSize: 1, items: [{ titleId: c.A.secondTitleId, quantity: 1, hit: false }] }),
    ],
  },
  {
    module: "@/app/(app)/vart-lager/mystery/actions",
    name: "packMystery",
    allowed: FIELD,
    args: (c) => [
      sink(c, {
        placeId: c.A.centralLocationId,
        batches: 1,
        recipeId: c.idsA.mystery_recipes,
        clientId: "00000000-0000-4000-8000-000000000077",
      }),
    ],
  },
  {
    module: "@/app/(app)/vart-lager/mystery/actions",
    name: "undoMysteryPack",
    allowed: FIELD,
    args: (c) => [sink(c, { packingId: c.idsA.mystery_packings })],
  },
  {
    module: "@/app/(app)/vart-lager/mystery/actions",
    name: "setMysteryCost",
    allowed: OP,
    args: (c) => [sink(c, { unitCostOre: 1 })],
  },
  // Mystery-kalkylen: "Uppdatera priset från i dag" / "Rätta priset"
  {
    module: "@/app/(app)/vart-lager/mystery/actions",
    name: "updateMysteryCost",
    allowed: OP,
    args: (c) => [sink(c, { expectedOre: 1, mode: "correct" })],
  },
  // Prisråd: målet för marginalen (Lönsamhet)
  {
    module: "@/app/(app)/lonsamhet/actions",
    name: "setTargetMargin",
    allowed: OP,
    args: () => [{ targetMarginBp: 3300 }],
  },
  // Rutt (V2, även Hem → Lägg i rutten): ändra dagens rutt och ångra (route_day_changes),
  // dagens gräns (organization_settings)
  {
    module: "@/app/(app)/rutt/actions",
    name: "changeRoute",
    allowed: FIELD,
    args: (c) => [c.A.machineId, "add"],
  },
  {
    module: "@/app/(app)/rutt/actions",
    name: "undoRouteChange",
    allowed: FIELD,
    args: () => ["00000000-0000-4000-8000-000000000001", null],
  },
  {
    module: "@/app/(app)/rutt/actions",
    name: "saveRouteLimits",
    allowed: OP,
    args: () => [{ maxStops: 6, maxPacks: 350, weekdays: [1, 2, 3, 4, 5] }],
  },
  // Marknad
  {
    module: "@/app/(app)/marknad/actions",
    name: "createRelease",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "updateRelease",
    allowed: OP,
    args: id("releases"),
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "deleteRelease",
    allowed: OP,
    args: id("releases"),
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "lockReleasePlan",
    allowed: OP,
    args: id("releases"),
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "unlockReleasePlan",
    allowed: OP,
    args: id("releases"),
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "createQuote",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "deleteQuote",
    allowed: OP,
    args: id("supplier_price_quotes"),
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "saveSlots",
    allowed: OP,
    args: (c) => [sink(c, { slots: [] })],
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "implementAssortment",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "startExperiment",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/marknad/actions",
    name: "stopExperiment",
    allowed: OP,
    args: id("price_experiments"),
  },
  // Order (läsning)
  {
    module: "@/app/(app)/order/actions",
    name: "loadMoreOrders",
    allowed: ECON,
    readOnly: true,
    args: () => ["period=allt", { offset: 0, afterId: null }],
  },
  {
    module: "@/app/(app)/order/actions",
    name: "getOrderDetail",
    allowed: ECON,
    readOnly: true,
    args: (c) => [c.A.orderIds[0]],
  },
  // Order: markera som testköp och ångra (ägare, admin; 20261105070000_testkop.sql)
  {
    module: "@/app/(app)/order/actions",
    name: "setTestPurchase",
    allowed: OP,
    args: (c) => [c.A.orderIds[0], true],
  },
  // Prognos och inköp
  {
    module: "@/app/(app)/prognos/actions",
    name: "createSupplier",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "updateSupplier",
    allowed: OP,
    args: id("suppliers"),
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "archiveSupplier",
    allowed: OP,
    args: id("suppliers"),
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "saveSupplierItem",
    allowed: OP,
    args: id("supplier_items"),
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "deleteSupplierItem",
    allowed: OP,
    args: id("supplier_items"),
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "createPurchaseOrder",
    allowed: OP,
    args: (c) => [sink(c, { lines: [{ titleId: c.A.titleId, quantity: 1 }] })],
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "markPurchaseOrderOrdered",
    allowed: OP,
    args: id("purchase_orders"),
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "cancelPurchaseOrder",
    allowed: OP,
    args: id("purchase_orders"),
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "receivePurchaseOrder",
    allowed: OP,
    args: id("purchase_orders"),
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "closePurchaseOrder",
    allowed: OP,
    args: id("purchase_orders"),
  },
  // Runda 2 (T3): "Beställt", "Kom fram" och "Kommer inte" direkt på inköpslistan
  {
    module: "@/app/(app)/prognos/actions",
    name: "markOrdered",
    allowed: OP,
    args: (c) => [sink(c, { quantity: 1 })],
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "markArrived",
    allowed: OP,
    args: (c) => [sink(c, { quantity: 1 })],
  },
  {
    module: "@/app/(app)/prognos/actions",
    name: "markNotComing",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // Rapporter
  // En butiksrapport per butik hos en butiksägare (bara ägare och admin).
  {
    module: "@/app/(app)/rapporter/owner-actions",
    name: "createOwnerReports",
    allowed: OP,
    args: (c) => [sink(c, { ownerId: c.idsA.store_owners ?? c.A.storeId, month: "2025-03" })],
  },
  {
    module: "@/app/(app)/rapporter/actions",
    name: "createReport",
    allowed: OP,
    args: (c) => [sink(c, { type: "bokforing" })],
  },
  {
    module: "@/app/(app)/rapporter/actions",
    name: "approveReport",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/app/(app)/rapporter/actions",
    name: "sendReport",
    allowed: OP,
    args: (c) => [sink(c, { recipientIds: [c.idsA.report_recipients] })],
  },
  {
    module: "@/app/(app)/rapporter/actions",
    name: "createRecipient",
    allowed: OP,
    args: (c) => [sink(c, { kind: "accountant" })],
  },
  {
    module: "@/app/(app)/rapporter/actions",
    name: "setRecipientActive",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // Butiksportalen (från appen)
  {
    module: "@/server/portal/actions",
    name: "inviteStoreUser",
    allowed: OP,
    args: (c) => [sink(c, { email: "butik-rodteam@example.se" })],
  },
  {
    module: "@/server/portal/actions",
    name: "removeStoreUser",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  {
    module: "@/server/portal/actions",
    name: "revokeStoreInvitation",
    allowed: OP,
    args: (c) => [sink(c)],
  },
  // Kampanjer och gratis-pack (skriver till Awish efter bekräftelse; bara ägare och admin)
  {
    module: "@/app/(app)/kampanjer/actions",
    name: "createCampaign",
    allowed: OP,
    args: () => {
      const form = new FormData();
      form.set(
        "input",
        JSON.stringify({
          title: "Rödteam",
          machineIds: [],
          startsOn: null,
          endsOn: TODAY,
          titleId: null,
          reuseImageFrom: null,
        }),
      );
      return [form];
    },
  },
  {
    module: "@/app/(app)/kampanjer/actions",
    name: "stopCampaign",
    allowed: OP,
    args: (c) => [c.idsA.campaigns],
  },
  {
    module: "@/app/(app)/kampanjer/actions",
    name: "retryCampaign",
    allowed: OP,
    args: (c) => [c.idsA.campaigns],
  },
  {
    module: "@/app/(app)/kampanjer/actions",
    name: "loadFreePackChoices",
    allowed: OP,
    readOnly: true,
    args: (c) => [c.A.machineId],
  },
  {
    module: "@/app/(app)/kampanjer/actions",
    name: "createFreePacks",
    allowed: OP,
    args: (c) => [
      {
        machineId: c.A.machineId,
        productId: "1",
        quantity: 1,
        days: 7,
        reason: "giveaway",
        recipient: null,
        note: null,
      },
    ],
  },
  // Månadsavräkning per butik (Butiker → Butiksportal; bara ägare och admin)
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "markSettlementPaid",
    allowed: OP,
    args: (c) => [c.idsA.store_settlements, TODAY, 0],
  },
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "createMissingSettlements",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "undoSettlementPaid",
    allowed: OP,
    args: (c) => [c.idsA.store_settlements],
  },
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "recomputeSettlement",
    allowed: OP,
    args: (c) => [c.idsA.store_settlements],
  },
  // Skillnaden på en betald avräkning läggs på nästa, och rättelsen kan tas bort
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "carrySettlementDifference",
    allowed: OP,
    args: (c) => [c.idsA.store_settlements, 100],
  },
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "removeSettlementCorrection",
    allowed: OP,
    args: (c) => [c.idsA.store_settlements, c.idsA.store_settlements],
  },
  // Betalning till en butik för en egen period (20261221000000_butiksbetalning_period.sql)
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "previewStorePayment",
    allowed: OP,
    args: (c) => [
      {
        storeId: c.idsA.stores,
        paidOn: TODAY,
        amountOre: 100,
        periodStart: "2025-03-01",
        periodEnd: "2025-03-14",
      },
    ],
  },
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "registerStorePayment",
    allowed: OP,
    args: (c) => [
      {
        storeId: c.idsA.stores,
        paidOn: TODAY,
        amountOre: 100,
        periodStart: "2025-03-01",
        periodEnd: "2025-03-14",
      },
      [100],
    ],
  },
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "deleteStorePayment",
    allowed: OP,
    args: (c) => [c.idsA.store_payments],
  },
  // Slutreglerad betalning (20270103000000_slutreglerad.sql)
  {
    module: "@/app/(app)/butiker/settlement-actions",
    name: "setStorePaymentSettled",
    allowed: OP,
    args: (c) => [c.idsA.store_payments, true],
  },
  // Stängda månader: bara ägaren öppnar, ägare och admin stänger
  {
    module: "@/app/(app)/_manad/actions",
    name: "reopenMonth",
    allowed: ["owner"],
    args: () => ["2024-12", "Rödteam"],
  },
  {
    module: "@/app/(app)/_manad/actions",
    name: "closeMonth",
    allowed: OP,
    args: () => ["2025-01"],
  },
  // Signering på plats: engångslänk till avtalets PDF (bara ägare och admin)
  {
    module: "@/app/(app)/avtal/actions",
    name: "createSigningLink",
    allowed: OP,
    args: (c) => [c.idsA.contracts],
  },
  // Inbjudan (auth)
  {
    module: "@/server/actions/auth",
    name: "createInvite",
    allowed: OP,
    args: (c) => [{ organizationId: c.A.orgId, email: "x-rodteam@example.se", role: "owner" }],
  },
  // Runda 2, T5: Pengar
  {
    module: "@/app/(app)/installningar/_actions/settings",
    name: "setVatAcknowledged",
    allowed: OP,
    args: () => [true],
  },
  {
    module: "@/app/(app)/rapporter/actions",
    name: "markReportShared",
    allowed: OP,
    args: (c) => [{ reportId: c.idsA.reports }],
  },
  {
    module: "@/app/(app)/ekonomi/actions",
    name: "addManualPayout",
    allowed: OP,
    args: () => [{ start: "2025-01-01", end: "2025-01-31", amount: "100", paidOn: "2025-02-01" }],
  },
  // Kortsystem: utbetalning från Loomis Pay inskriven för hand (bara ägare och admin).
  {
    module: "@/app/(app)/ekonomi/actions",
    name: "addLoomisPayout",
    allowed: OP,
    args: () => [{ start: "2025-01-01", end: "2025-01-31", amount: "100", paidOn: "2025-02-01" }],
  },
  {
    module: "@/app/(app)/ekonomi/actions",
    name: "applyStatementCardFee",
    allowed: OP,
    args: () => [{ payoutId: "00000000-0000-4000-8000-000000000000" }],
  },
  {
    module: "@/app/(app)/ekonomi/actions",
    name: "payoutExpectation",
    allowed: OP,
    args: () => [{ start: "2025-01-01", end: "2025-01-31" }],
  },
  // Runda 2, spår T1: "Försök igen" i Fyll på (sändningen till Awish gick inte fram).
  {
    module: "@/app/fyll-pa/actions",
    name: "retryAwishPush",
    allowed: FIELD,
    args: (c) => [{ machineId: c.A.machineId }],
  },
  // Runda 2, T6: Kontrakt, "Ändra start till 14 okt." (bara ägare och admin)
  {
    module: "@/app/(app)/avtal/actions",
    name: "moveContractStart",
    allowed: OP,
    args: (c) => [{ contractId: c.idsA.contracts }],
  },
  // Styrning, katalog och medlemmar via Awishs gRPC-API (v1.2.41): bara ägare och admin.
  {
    module: "@/app/(app)/inkopspriser/kategorier/actions",
    name: "previewCategory",
    allowed: OP,
    readOnly: true,
    args: (c) => [sink(c, { title: "Rödteam" })],
  },
  {
    module: "@/app/(app)/inkopspriser/kategorier/actions",
    name: "applyCategory",
    allowed: OP,
    args: (c) => [sink(c, { title: "Rödteam", idempotencyKey: crypto.randomUUID() })],
  },
  {
    module: "@/app/(app)/inkopspriser/kategorier/actions",
    name: "categorySlots",
    allowed: OP,
    readOnly: true,
    args: (c) => [c.A.machineId],
  },
  {
    module: "@/app/(app)/inkopspriser/kategorier/actions",
    name: "previewBatchCategory",
    allowed: OP,
    readOnly: true,
    args: (c) => [sink(c, { productIds: ["1"], categoryId: "1" })],
  },
  {
    module: "@/app/(app)/inkopspriser/kategorier/actions",
    name: "applyBatchCategory",
    allowed: OP,
    args: (c) => [
      sink(c, { productIds: ["1"], categoryId: "1", idempotencyKey: crypto.randomUUID() }),
    ],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/goods-api-actions",
    name: "goodCategories",
    allowed: OP,
    readOnly: true,
    args: () => [],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/goods-api-actions",
    name: "previewGoodCategory",
    allowed: OP,
    readOnly: true,
    args: (c) => [sink(c, { goodId: "1", categoryId: "1" })],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/goods-api-actions",
    name: "setGoodCategory",
    allowed: OP,
    args: (c) => [sink(c, { goodId: "1", categoryId: "1", idempotencyKey: crypto.randomUUID() })],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/goods-api-actions",
    name: "previewDeleteGood",
    allowed: OP,
    readOnly: true,
    args: (c) => [sink(c, { goodId: "1", goodName: "Rödteam" })],
  },
  {
    module: "@/app/(app)/inkopspriser/ny-produkt/goods-api-actions",
    name: "deleteGood",
    allowed: OP,
    args: (c) => [
      sink(c, { goodId: "1", goodName: "Rödteam", idempotencyKey: crypto.randomUUID() }),
    ],
  },
  {
    module: "@/app/(app)/kampanjer/actions",
    name: "removeFromScreen",
    allowed: OP,
    args: (c) => [c.idsA.campaigns],
  },
  {
    module: "@/app/(app)/datakallor/awish-api-actions",
    name: "testAwishEndpoint",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/awish-api-actions",
    name: "testAwishSigning",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/awish-api-actions",
    name: "acknowledgeAwishVersionAction",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/awish-api-actions",
    name: "chooseInsecureEndpointAction",
    allowed: OP,
    args: () => [],
  },
  {
    module: "@/app/(app)/datakallor/awish-api-actions",
    name: "setAwishWritesViaAction",
    allowed: OP,
    args: () => [{ slot: "api", goods: "api" }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "previewPowerAction",
    allowed: OP,
    readOnly: true,
    args: (c) => [{ machineId: c.A.machineId, method: "REBOOT" }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "controlPowerAction",
    allowed: OP,
    args: (c) => [
      {
        machineId: c.A.machineId,
        method: "REBOOT",
        idempotencyKey: crypto.randomUUID(),
        fingerprint: "rt7",
      },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "previewPowerScheduleAction",
    allowed: OP,
    readOnly: true,
    args: (c) => [{ machineId: c.A.machineId, days: "1111111", on: "10:00", off: "21:00" }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "applyPowerScheduleAction",
    allowed: OP,
    args: (c) => [
      { machineId: c.A.machineId, days: "1111111", on: "10:00", off: "21:00" },
      { fingerprint: "rt7", idempotencyKey: crypto.randomUUID() },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "clearPowerScheduleAction",
    allowed: OP,
    args: (c) => [c.A.machineId, crypto.randomUUID()],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "previewShipmentAction",
    allowed: OP,
    readOnly: true,
    args: (c) => [{ machineId: c.A.machineId, productId: "1" }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "executeShipmentAction",
    allowed: OP,
    args: (c) => [
      { machineId: c.A.machineId, productId: "1" },
      {
        fingerprint: "rt7",
        idempotencyKey: crypto.randomUUID(),
        typed: "RT-1",
        reason: "Rödteam test",
      },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "previewMachineConfigAction",
    allowed: OP,
    readOnly: true,
    args: (c) => [{ machineId: c.A.machineId, carouselAdsEnabled: true }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "applyMachineConfigAction",
    allowed: OP,
    args: (c) => [
      { machineId: c.A.machineId, carouselAdsEnabled: true },
      { fingerprint: "rt7", idempotencyKey: crypto.randomUUID() },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "slotSwapChoicesAction",
    allowed: OP,
    readOnly: true,
    args: (c) => [c.A.machineId],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "previewSlotSwapAction",
    allowed: OP,
    readOnly: true,
    args: (c) => [{ machineId: c.A.machineId, productId: 1, goodId: 1, count: 1 }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "applySlotSwapAction",
    allowed: OP,
    args: (c) => [
      { machineId: c.A.machineId, productId: 1, goodId: 1, count: 1 },
      { fingerprint: "rt7", idempotencyKey: crypto.randomUUID(), confirmed: true },
    ],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "previewReplenishAction",
    allowed: OP,
    readOnly: true,
    args: (c) => [{ machineId: c.A.machineId, productIds: ["1"] }],
  },
  {
    module: "@/app/(app)/automater/[automat]/styr/actions",
    name: "applyReplenishAction",
    allowed: OP,
    args: (c) => [
      { machineId: c.A.machineId, productIds: ["1"] },
      { fingerprint: "rt7", idempotencyKey: crypto.randomUUID() },
    ],
  },
  {
    module: "@/app/(app)/installningar/medlemmar/actions",
    name: "previewMember",
    allowed: OP,
    readOnly: true,
    args: () => [{ op: "create", name: "Rödteam" }],
  },
  {
    module: "@/app/(app)/installningar/medlemmar/actions",
    name: "applyMember",
    allowed: OP,
    args: () => [
      { op: "create", name: "Rödteam", fingerprint: "rt7", idempotencyKey: crypto.randomUUID() },
    ],
  },
  {
    module: "@/app/(app)/installningar/awish/actions",
    name: "previewTimezone",
    allowed: OP,
    readOnly: true,
    args: () => [],
  },
  {
    module: "@/app/(app)/installningar/awish/actions",
    name: "applyTimezone",
    allowed: OP,
    args: () => [{ fingerprint: "rt7", idempotencyKey: crypto.randomUUID() }],
  },
];
