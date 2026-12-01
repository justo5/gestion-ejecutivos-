import { Injectable, NgZone } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, Observable, of } from 'rxjs';
import { map, catchError, tap } from 'rxjs/operators';
import { CollectedBy } from './cobros';
import { ClientStatus } from '../models/client-view.model';

// xlsx pesa varios cientos de kB y solo se usa al importar una planilla: se
// carga recién ahí con import() dinámico, fuera del bundle inicial.
type XlsxLib = typeof import('xlsx');

const IMAGES_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/1DgsNhUycGp_-sZBioKlBOP9gZ-RZ_Efwxz-T7nc0f0A/export?format=csv';

export interface CobroInfo {
  planId: number | null;
  collectedBy?: CollectedBy | null;
  collectedByMonth?: Record<string, CollectedBy>;
  paidMonths: string[];
  // Por cada mes de paidMonths, en qué mes calendario se cobró realmente.
  // Es lo que permite que un cobro atrasado (ej. julio pagado en agosto)
  // impacte en el total del mes en que efectivamente entró la plata.
  collectedInMonth?: Record<string, string>;
  gastosByMonth?: Record<string, number>;
  // Recordatorio manual de "facturar con IVA" por mes. Solo informativo, no
  // afecta ningún cálculo de montos.
  ivaByMonth?: Record<string, boolean>;
}

// Tipos de campaña que puede tener un cliente (selección múltiple, opcional).
export const CAMPAIGN_TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: 'mensajeria', label: 'Mensajería' },
  { value: 'conversion', label: 'Conversión' },
  { value: 'formulario', label: 'Formulario' },
  { value: 'interaccion', label: 'Interacción' },
];

export const campaignTypesLabel = (value: unknown): string | null => {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.map(v => CAMPAIGN_TYPE_OPTIONS.find(o => o.value === v)?.label ?? String(v)).join(', ');
};

export interface Client {
  id: string;
  name: string;
  fanpage: string | null;
  // Cuenta de Meta Ads del cliente (ej. "act_123456789012345"), usada para
  // traer sus campañas. Ver services/campaigns.ts.
  adAccountId: string | null;
  // Plan vigente hoy. Para el plan de un mes puntual usar planForMonth
  // (utils/client-plan.ts), que tiene en cuenta planHistory.
  plan: string | null;
  // yearMonth desde el que rige cada plan. null = el plan nunca cambió.
  planHistory?: Record<string, string | null> | null;
  country: string | null;
  sexo: string | null;
  edad: number | null;
  collectedBy: string | null;
  rubro: string | null;
  // Si el cliente factura con IVA. null = todavía no se especificó.
  iva: boolean | null;
  // Tipos de campaña (ver CAMPAIGN_TYPE_OPTIONS). Vacío = sin especificar.
  campaignTypes?: string[];
  active: boolean;
  contactDay: string | null;
  data: Record<string, unknown>;
  // Foto del cliente (URL o data URI subida desde el front). null = mostrar iniciales.
  imageUrl?: string | null;
  cobro: CobroInfo | null;
  // Fecha de baja (soft delete). No nulo = cliente eliminado: no debe
  // aparecer en Clientes ni generar cobros nuevos, pero su historial de
  // meses anteriores a esta fecha se sigue mostrando en Cobros.
  deletedAt?: string | null;
  // Motivo de la baja (texto libre). Solo tiene sentido si deletedAt no es nulo.
  deletedReason?: string | null;
  // Ficha extendida (notas, override de estado/link): persiste en el
  // backend, no en localStorage. El To Do vive en el tablero de Tareas. Puede no venir en payloads viejos (import),
  // por eso son opcionales/nullable.
  notes?: string | null;
  statusOverride?: ClientStatus | null;
  linkOverride?: string | null;
}

// Campos estáticos del cliente que se muestran en el modal de detalle, en el
// orden en que se renderizan. Cada uno mapea a una columna tipada de la tabla.
export const CLIENT_DETAIL_FIELDS: {
  key: keyof Client;
  label: string;
  // Transforma el valor crudo del cliente antes de mostrarlo (ej. booleanos a "Sí"/"No").
  format?: (value: unknown) => unknown;
}[] = [
  { key: 'fanpage', label: 'Fan page' },
  { key: 'plan', label: 'Plan' },
  { key: 'country', label: 'País' },
  { key: 'sexo', label: 'Sexo' },
  { key: 'edad', label: 'Edad' },
  { key: 'collectedBy', label: 'Quién cobra' },
  { key: 'rubro', label: 'Rubro' },
  { key: 'iva', label: 'IVA', format: (value) => (value === true ? 'Sí' : value === false ? 'No' : value) },
  { key: 'campaignTypes', label: 'Tipo de campaña', format: campaignTypesLabel },
  { key: 'contactDay', label: 'Día de contacto' },
];

export interface Executive {
  id: string;
  name: string;
  imageUrl: string;
  squad: string;
  clientCount: number;
  activeCount: number;
  clients: Client[];
}

interface ImportClientPayload {
  name: string;
  fanpage: string | null;
  plan: string | null;
  country: string | null;
  sexo: string | null;
  edad: number | null;
  collectedBy: string | null;
  active: boolean;
  contactDay: string | null;
  data: Record<string, unknown>;
}

interface ImportExecutivePayload {
  name: string;
  imageUrl?: string;
  squad?: string;
  clients: ImportClientPayload[];
}

@Injectable({
  providedIn: 'root',
})
export class ExecutivesService {
  private executivesSubject = new BehaviorSubject<Executive[]>([]);
  executives$ = this.executivesSubject.asObservable();

  private columnOptionsSubject = new BehaviorSubject<string[]>([]);
  columnOptions$ = this.columnOptionsSubject.asObservable();

  // Crecimiento acumulado de TODA la empresa, últimos 12 meses (más viejo →
  // más nuevo). A diferencia de executives$, el backend no lo filtra por
  // ejecutivo: cualquier usuario logueado ve el mismo dato, es el único
  // gráfico "general" que le llega a un ejecutivo no admin.
  private generalGrowthSubject = new BehaviorSubject<number[]>([]);
  generalGrowth$ = this.generalGrowthSubject.asObservable();

  constructor(private zone: NgZone, private http: HttpClient) {}

  refresh(): void {
    this.http.get<Executive[]>('/api/executives').subscribe((executives) => {
      this.executivesSubject.next(executives);
    });
    this.http.get<number[]>('/api/executives/growth/general').subscribe((counts) => {
      this.generalGrowthSubject.next(counts);
    });
  }

  get currentExecutives(): Executive[] {
    return this.executivesSubject.value;
  }

  findClient(clientId: string): Client | undefined {
    for (const exec of this.currentExecutives) {
      const client = exec.clients.find((c) => c.id === clientId);
      if (client) return client;
    }
    return undefined;
  }

  // Aplica una actualización puntual de un cliente ya cargado en el store,
  // sin pegarle de nuevo al backend. Lo usan las funciones de la ficha
  // extendida (notas/estado/link/to do) después de que el PATCH/POST/DELETE
  // correspondiente confirmó en el servidor, para que la UI se refresque al
  // toque en vez de esperar un refresh() completo.
  patchClientLocal(clientId: string, patch: (client: Client) => Client): void {
    const executives = this.currentExecutives.map((exec) => {
      if (!exec.clients.some((c) => c.id === clientId)) return exec;
      return {
        ...exec,
        clients: exec.clients.map((client) => (client.id === clientId ? patch(client) : client)),
      };
    });
    this.executivesSubject.next(executives);
  }

  // Aplica el cambio de "pagado" (+ en qué mes se cobró cada mes adeudado)
  // sobre el store para que la vista (filas y totales) se recalcule en el
  // acto, sin esperar el ida y vuelta al servidor. Devuelve el estado previo,
  // para poder revertir si el PATCH falla.
  setClientCollection(
    clientId: string,
    paidMonths: string[],
    collectedInMonth: Record<string, string>,
  ): { paidMonths: string[]; collectedInMonth: Record<string, string> } {
    let previous = { paidMonths: [] as string[], collectedInMonth: {} as Record<string, string> };
    const executives = this.executivesSubject.value.map((exec) => {
      if (!exec.clients.some((c) => c.id === clientId)) return exec;
      return {
        ...exec,
        clients: exec.clients.map((client) => {
          if (client.id !== clientId) return client;
          previous = {
            paidMonths: client.cobro?.paidMonths ?? [],
            collectedInMonth: client.cobro?.collectedInMonth ?? {},
          };
          const cobro: CobroInfo = client.cobro
            ? { ...client.cobro, paidMonths, collectedInMonth }
            : { planId: null, paidMonths, collectedInMonth };
          return { ...client, cobro };
        }),
      };
    });
    this.executivesSubject.next(executives);
    return previous;
  }

  // Igual que setClientPaidMonths pero para el gasto de un mes puntual.
  // Devuelve el gastosByMonth previo para poder revertir si el PATCH falla.
  setClientGastosByMonth(clientId: string, gastosByMonth: Record<string, number>): Record<string, number> {
    let previous: Record<string, number> = {};
    const executives = this.executivesSubject.value.map((exec) => {
      if (!exec.clients.some((c) => c.id === clientId)) return exec;
      return {
        ...exec,
        clients: exec.clients.map((client) => {
          if (client.id !== clientId) return client;
          previous = client.cobro?.gastosByMonth ?? {};
          const cobro: CobroInfo = client.cobro
            ? { ...client.cobro, gastosByMonth }
            : { planId: null, paidMonths: [], gastosByMonth };
          return { ...client, cobro };
        }),
      };
    });
    this.executivesSubject.next(executives);
    return previous;
  }

  // Igual que setClientGastosByMonth pero para el recordatorio de IVA.
  // Devuelve el ivaByMonth previo para poder revertir si el PATCH falla.
  setClientIvaByMonth(clientId: string, ivaByMonth: Record<string, boolean>): Record<string, boolean> {
    let previous: Record<string, boolean> = {};
    const executives = this.executivesSubject.value.map((exec) => {
      if (!exec.clients.some((c) => c.id === clientId)) return exec;
      return {
        ...exec,
        clients: exec.clients.map((client) => {
          if (client.id !== clientId) return client;
          previous = client.cobro?.ivaByMonth ?? {};
          const cobro: CobroInfo = client.cobro
            ? { ...client.cobro, ivaByMonth }
            : { planId: null, paidMonths: [], ivaByMonth };
          return { ...client, cobro };
        }),
      };
    });
    this.executivesSubject.next(executives);
    return previous;
  }

  private loadImagesMap(XLSX: XlsxLib) {
    return this.http.get(IMAGES_SHEET_URL, { responseType: 'text' }).pipe(
      map(csvText => {
        const wb = XLSX.read(csvText, { type: 'string' });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        const rows: any[] = XLSX.utils.sheet_to_json(sheet);
        const result = new Map<string, string>();
        rows.forEach(row => {
          const keys = Object.keys(row);
          const nameKey = keys.find(k => /ejecutivo|responsable|nombre|name/i.test(k)) ?? keys[0];
          const urlKey = keys.find(k => /url|imagen|image|foto|photo/i.test(k)) ?? keys[1];
          const name = String(row[nameKey] ?? '').trim().toLowerCase();
          const url = String(row[urlKey] ?? '').trim();
          if (name && url) result.set(name, url);
        });
        return result;
      }),
      catchError(() => of(new Map<string, string>()))
    );
  }

  private resolveImage(executiveName: string, imagesMap: Map<string, string>): string {
    const lower = executiveName.toLowerCase();
    const words = lower.split(/\s+/);
    for (const [key, url] of imagesMap) {
      if (lower === key || words.some(w => w === key) || lower.startsWith(key + ' ')) {
        return url;
      }
    }
    return '';
  }

  private rowsToClients(rows: any[]): ImportClientPayload[] {
    if (rows.length === 0) return [];
    const headers = Object.keys(rows[0]);
    const estadoCol = headers.find(h => /estado|status/i.test(h));
    const diaCol = headers.find(h => /^dia$|^d[íi]a$/i.test(h.trim()));
    const fanpageCol = headers.find(h => /fan\s*page/i.test(h));
    const planCol = headers.find(h => /plan|observaci[óo]n/i.test(h));
    const countryCol = headers.find(h => /pa[íi]s|country/i.test(h));
    const sexoCol = headers.find(h => /sexo|g[ée]nero|gender/i.test(h));
    const edadCol = headers.find(h => /edad|age/i.test(h));
    const collectedByCol = headers.find(h => /qui[ée]n\s*cobra|cobra/i.test(h));
    const businessNameCol =
      headers.find(h => /negocio|empresa|business|razón|razon|nombre|cliente/i.test(h)) ??
      fanpageCol ??
      headers[0];

    const text = (row: any, col: string | undefined): string | null => {
      if (!col) return null;
      const value = String(row[col] ?? '').trim();
      return value || null;
    };

    const number = (row: any, col: string | undefined): number | null => {
      if (!col) return null;
      const value = parseInt(String(row[col] ?? '').trim(), 10);
      return isNaN(value) ? null : value;
    };

    return rows.map((row, idx) => {
      const rawName = String(row[businessNameCol] ?? '').trim();
      const active = estadoCol ? /activo|active/i.test(String(row[estadoCol] ?? '')) : false;
      const diaRaw = diaCol ? String(row[diaCol] ?? '').trim() : '';
      let contactDay: string | null = null;
      if (diaRaw) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(diaRaw)) {
          contactDay = diaRaw;
        } else {
          const dayNum = parseInt(diaRaw, 10);
          if (dayNum >= 1 && dayNum <= 31) {
            const now = new Date();
            const y = now.getFullYear();
            const m = String(now.getMonth() + 1).padStart(2, '0');
            const d = String(dayNum).padStart(2, '0');
            contactDay = `${y}-${m}-${d}`;
          }
        }
      }
      return {
        name: rawName || `Cliente ${idx + 1}`,
        fanpage: text(row, fanpageCol),
        plan: text(row, planCol),
        country: text(row, countryCol),
        sexo: text(row, sexoCol),
        edad: number(row, edadCol),
        collectedBy: text(row, collectedByCol),
        active,
        contactDay,
        data: row,
      };
    });
  }

  private groupRows(rows: any[], nameColumn: string): ImportExecutivePayload[] {
    if (rows.length === 0) return [];
    const headers = Object.keys(rows[0]);
    const squadCol = headers.find(h => /squad/i.test(h));

    const grouped = new Map<string, any[]>();
    rows.forEach(row => {
      const name = String(row[nameColumn] ?? '').trim();
      if (!name) return;
      if (!grouped.has(name)) grouped.set(name, []);
      grouped.get(name)!.push(row);
    });

    const executives: ImportExecutivePayload[] = [];
    grouped.forEach((groupRows, name) => {
      const squads = squadCol
        ? [...new Set(groupRows.map(r => String(r[squadCol] ?? '').trim()).filter(Boolean))]
        : [];

      executives.push({ name, squad: squads.join(' / '), clients: this.rowsToClients(groupRows) });
    });

    return executives;
  }

  parseFile(file: File): void {
    const reader = new FileReader();
    reader.onload = async (e: ProgressEvent<FileReader>) => {
      const XLSX = await import('xlsx');
      this.zone.run(() => {
        const data = new Uint8Array(e.target!.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        const rows: any[] = XLSX.utils.sheet_to_json(sheet, { header: 1 });
        if (rows.length === 0) return;
        const headers: string[] = rows[0].map((h: any) => String(h).trim());
        this.columnOptionsSubject.next(headers);
      });
    };
    reader.readAsArrayBuffer(file);
  }

  importFromFile(file: File, nameColumn: string): void {
    const reader = new FileReader();
    reader.onload = async (e: ProgressEvent<FileReader>) => {
      const XLSX = await import('xlsx');
      const data = new Uint8Array(e.target!.result as ArrayBuffer);
      const workbook = XLSX.read(data, { type: 'array' });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows: any[] = XLSX.utils.sheet_to_json(sheet);
      const executives = this.groupRows(rows, nameColumn);

      this.loadImagesMap(XLSX).subscribe(images => {
        const withImages = executives.map(exec => ({
          ...exec,
          imageUrl: this.resolveImage(exec.name, images),
        }));
        this.http.post('/api/executives/import', { executives: withImages }).subscribe(() => {
          this.zone.run(() => this.refresh());
        });
      });
    };
    reader.readAsArrayBuffer(file);
  }

  createClient(
    payload: {
      name: string;
      fanpage: string | null;
      plan: string | null;
      country: string | null;
      sexo: string | null;
      edad: number | null;
      collectedBy: string | null;
      rubro: string | null;
      iva: boolean | null;
      campaignTypes: string[];
      active: boolean;
      contactDay: string | null;
    },
    executiveId?: string,
  ): Observable<Client> {
    const body = executiveId ? { ...payload, executiveId } : payload;
    return this.http.post<Client>('/api/clients', body).pipe(tap(() => this.refresh()));
  }

  updateClient(
    clientId: string,
    payload: {
      name: string;
      fanpage: string | null;
      plan: string | null;
      country: string | null;
      sexo: string | null;
      edad: number | null;
      collectedBy: string | null;
      rubro: string | null;
      iva: boolean | null;
      campaignTypes: string[];
      active: boolean;
      contactDay: string | null;
    },
  ): Observable<Client> {
    return this.http.patch<Client>(`/api/clients/${clientId}`, payload).pipe(tap(() => this.refresh()));
  }

  deleteClient(clientId: string): Observable<void> {
    return this.http.delete<void>(`/api/clients/${clientId}`).pipe(tap(() => this.refresh()));
  }

  // Edita la fecha ('YYYY-MM-DD') y/o el motivo de una baja ya existente.
  updateBaja(clientId: string, payload: { deletedAt?: string; deletedReason?: string | null }): Observable<Client> {
    return this.http.patch<Client>(`/api/clients/${clientId}/baja`, payload).pipe(tap(() => this.refresh()));
  }

  // Deshace la baja: el cliente vuelve a estar vigente (activo en Clientes y Cobros).
  removeBaja(clientId: string): Observable<void> {
    return this.http.delete<void>(`/api/clients/${clientId}/baja`).pipe(tap(() => this.refresh()));
  }

  // Borra el cliente de forma definitiva (con su historial de cobros y to do).
  // Irreversible; el backend solo lo permite sobre clientes ya dados de baja.
  deleteClientPermanently(clientId: string): Observable<void> {
    return this.http.delete<void>(`/api/clients/${clientId}/permanent`).pipe(tap(() => this.refresh()));
  }

  updateAdAccountId(clientId: string, adAccountId: string | null): Observable<Client> {
    return this.http.patch<Client>(`/api/clients/${clientId}`, { adAccountId }).pipe(
      tap(() => this.patchClientLocal(clientId, (client) => ({ ...client, adAccountId }))),
    );
  }

  updateClientImage(clientId: string, imageUrl: string): void {
    this.http.patch(`/api/clients/${clientId}/image`, { imageUrl }).subscribe(() => {
      this.patchClientLocal(clientId, (client) => ({ ...client, imageUrl }));
    });
  }

  updateImage(executiveId: string, imageUrl: string): void {
    this.http.patch(`/api/executives/${executiveId}/image`, { imageUrl }).subscribe(() => {
      const current = this.executivesSubject.value.map(exec =>
        exec.id === executiveId ? { ...exec, imageUrl } : exec
      );
      this.executivesSubject.next(current);
    });
  }

  // --- CRUD de ejecutivos (solo admin) ---

  // email + password (opcionales, van juntos) crean además el usuario con el
  // que el ejecutivo inicia sesión.
  createExecutive(payload: {
    name: string;
    squad: string | null;
    email?: string;
    password?: string;
  }): Observable<Executive> {
    return this.http.post<Executive>('/api/executives', payload).pipe(tap(() => this.refresh()));
  }

  updateExecutive(id: string, payload: { name: string; squad: string | null }): Observable<Executive> {
    return this.http.patch<Executive>(`/api/executives/${id}`, payload).pipe(tap(() => this.refresh()));
  }

  // El backend rechaza (409) borrar un ejecutivo que todavía tiene clientes.
  deleteExecutive(id: string): Observable<void> {
    return this.http.delete<void>(`/api/executives/${id}`).pipe(tap(() => this.refresh()));
  }

  // Traspasa clientes puntuales (clientIds) o, si se omite, toda la cartera
  // del ejecutivo `fromId` al ejecutivo `targetExecutiveId`.
  transferClients(
    fromId: string,
    targetExecutiveId: string,
    clientIds?: string[],
  ): Observable<{ transferred: number }> {
    return this.http
      .post<{ transferred: number }>(`/api/executives/${fromId}/transfer-clients`, {
        targetExecutiveId,
        ...(clientIds && { clientIds }),
      })
      .pipe(tap(() => this.refresh()));
  }

  clear(): void {
    this.columnOptionsSubject.next([]);
  }
}
