import { Injectable } from '@angular/core';
import { formatGoalMonth, formatYearMonth, DashboardGoal, PlanConfig } from './config';
import { CAMPAIGN_TYPE_OPTIONS, Client, Executive } from './executives';
import { ClientViewBuilder } from './client-view-builder';
import { ClientCardView } from '../models/client-view.model';
import {
  BarItem,
  ChurnFilterOptions,
  ChurnFilters,
  ChurnReport,
  ClientDetailRow,
  DashboardViewModel,
  NO_CAMPAIGN_TYPE,
  GroupDetail,
  MonthDetail,
} from '../models/dashboard.model';
import { ChartGoal, LineSeries } from '../components/charts/multi-line-chart/multi-line-chart';
import { clientDisplayName } from '../utils/client-display-name';
import { money } from '../utils/money';

// Paleta categórica validada (8 tonos, orden fijo, contraste y separación CVD
// chequeados contra la superficie oscura de la app con el validador de la
// skill de dataviz). El grupo 9° en adelante no inventa un tono más: se
// pliega en "Otros".
const SERIES_COLORS = [
  '#3987e5', // azul
  '#d95926', // naranja
  '#199e70', // aqua
  '#c98500', // amarillo
  '#d55181', // magenta
  '#008300', // verde
  '#9085e9', // violeta
  '#e66767', // rojo
];
const OTHER_COLOR = '#6b6b70';
const MAX_SERIES = 8;
// Orden fijo del semáforo, sea cual sea la cantidad de clientes en cada
// estado: nunca se reordena por ranking.
const STATUS_ORDER = ['Verde', 'Amarillo', 'Rojo'];

interface Row {
  client: Client;
  view: ClientCardView;
}

// Cliente con tiempo de vida ya calculado (contactDay -> hoy, o -> deletedAt
// si se dio de baja). A diferencia de `rows`/`churnRows` por separado, acá se
// mezclan activos y dados de baja a propósito: el tiempo de vida es una
// métrica que tiene sentido para ambos.
interface LifeRow {
  row: Row;
  months: number;
  days: number;
  churned: boolean;
}

// Meses completos entre dos fechas (mismo criterio que ClientViewBuilder).
function monthsBetween(from: Date, to: Date): number {
  return Math.max(0, (to.getFullYear() - from.getFullYear()) * 12 + (to.getMonth() - from.getMonth()));
}

const MS_PER_DAY = 1000 * 60 * 60 * 24;

// Días completos entre dos fechas, mismo criterio que monthsBetween pero en
// días: se usa para el tiempo de vida general y por ejecutivo, donde se pidió
// la unidad en días en vez de "X años Y meses".
function daysBetween(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / MS_PER_DAY));
}

// 14 -> "1 año 2 meses", 6 -> "6 meses". Se usa para el tiempo de vida por
// rubro, donde un número de meses de dos dígitos se lee peor que la forma en
// años.
function formatLifetime(months: number): string {
  if (months < 12) return `${months} mes${months === 1 ? '' : 'es'}`;
  const years = Math.floor(months / 12);
  const restMonths = months % 12;
  const yearsLabel = `${years} año${years === 1 ? '' : 's'}`;
  return restMonths ? `${yearsLabel} ${restMonths} mes${restMonths === 1 ? '' : 'es'}` : yearsLabel;
}

// 1 -> "1 día", 45 -> "45 días". Se usa para el tiempo de vida general (KPI)
// y por ejecutivo, siempre en días sin convertir a meses/años.
function formatDays(days: number): string {
  return `${days} día${days === 1 ? '' : 's'}`;
}

// Arma el view-model del dashboard (KPIs, series de tendencia, paneles de
// barras y el detalle de clientes de cada uno) a partir de los ejecutivos y
// sus clientes. Es lógica pura: la página solo la invoca y reparte el
// resultado a los componentes hijos.
@Injectable({ providedIn: 'root' })
export class DashboardViewBuilder {
  constructor(private viewBuilder: ClientViewBuilder) {}

  buildViewModel(
    executives: Executive[],
    plans: PlanConfig[],
    generalGrowth: number[],
    goal: DashboardGoal | null,
  ): DashboardViewModel {
    // Ficha "rica" por cliente (estado, salud, serie de pagos, monto del
    // plan): es la misma que arma la vista de Clientes, reusada acá para no
    // duplicar reglas de negocio (vencimientos, salud de pago, resolución de
    // precio del plan).
    const rows: Row[] = [];
    // Clientes dados de baja (soft delete): no cuentan para las analíticas de
    // arriba, pero su fecha de baja (deletedAt) es justamente lo que alimenta
    // el gráfico de bajas más abajo.
    const churnRows: Row[] = [];
    executives.forEach(exec => {
      exec.clients.forEach(client => {
        if (client.deletedAt) {
          churnRows.push({ client, view: this.viewBuilder.build(client, exec.name, exec.squad, plans) });
          return;
        }
        rows.push({ client, view: this.viewBuilder.build(client, exec.name, exec.squad, plans) });
      });
    });

    if (rows.length === 0) return this.emptyViewModel(generalGrowth, goal);

    const activeRows = rows.filter(r => r.client.active);

    const statusCounts = { active: 0, warning: 0, critical: 0 };
    rows.forEach(r => statusCounts[r.view.status]++);
    const statusBars: BarItem[] = [
      this.statusBar('Verde', statusCounts.active, rows.length, 'var(--verde)'),
      this.statusBar('Amarillo', statusCounts.warning, rows.length, 'var(--naranja)'),
      this.statusBar('Rojo', statusCounts.critical, rows.length, 'var(--rojo)'),
    ];

    // Cartera mensual: solo clientes activos, es la recurrencia esperada.
    const mrr = activeRows.reduce((sum, r) => sum + r.view.monthlyAmount, 0);
    // Pendiente: deuda acumulada real, sea o no el cliente activo hoy.
    const pendingTotal = rows.reduce((sum, r) => sum + r.view.pendingAmount, 0);
    // % de clientes activos que ya pagaron el mes en curso (último valor de
    // paymentSeries = mes actual, ver ClientViewBuilder). No es un promedio
    // de salud individual: es "de los que tienen que pagar este mes, cuántos
    // ya pagaron".
    const paidThisMonth = activeRows.filter(r => r.view.paymentSeries[r.view.paymentSeries.length - 1] === 1).length;
    const collectedPct = activeRows.length ? Math.round((paidThisMonth / activeRows.length) * 100) : 0;

    const now = new Date();

    // Tiempo de vida: contactDay -> hoy para los activos, contactDay ->
    // deletedAt para los dados de baja. Se descartan los clientes sin
    // contactDay cargado, porque no hay fecha de alta desde la cual contar.
    const lifeRows: LifeRow[] = [...rows, ...churnRows]
      .filter(r => !!r.client.contactDay)
      .map(r => {
        const start = new Date(r.client.contactDay + 'T00:00:00');
        const end = r.client.deletedAt ? new Date(r.client.deletedAt) : now;
        return {
          row: r,
          months: monthsBetween(start, end),
          days: daysBetween(start, end),
          churned: !!r.client.deletedAt,
        };
      });

    // Tiempo de vida promedio general (KPI), en días: mezcla activos y dados
    // de baja igual que lifeRows.
    const lifetimeAvgDays = lifeRows.length
      ? Math.round(lifeRows.reduce((sum, lr) => sum + lr.days, 0) / lifeRows.length)
      : 0;

    // Se arma antes del loop de meses para reusar su color por ejecutivo en
    // el desglose mensual del porcentaje de bajas: así cada ejecutivo tiene
    // el mismo tono en todos los meses y en el panel "por ejecutivo".
    const churnExecutiveGroups = this.buildChurnGroupDetail(rows, churnRows);
    const churnColorByExec = new Map(churnExecutiveGroups.map(g => [g.label, g.color]));

    const monthLabels: string[] = [];
    const monthYms: string[] = [];
    const revenueSeries: number[] = [];
    const newClientsSeries: number[] = [];
    const churnSeries: number[] = [];
    const revenueMonthDetails: MonthDetail[] = [];
    const newClientsMonthDetails: MonthDetail[] = [];
    const churnMonthDetails: MonthDetail[] = [];
    const churnPctMonthDetails: MonthDetail[] = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      monthLabels.push(d.toLocaleDateString('es-AR', { month: 'short' }));
      const ym = formatYearMonth(d);
      monthYms.push(ym);
      const idx = 11 - i; // mismo orden que view.paymentSeries (más viejo → más nuevo)

      const paidRows = rows.filter(r => r.view.paymentSeries[idx] === 1);
      // Precio del plan que regía ese mes, no el actual: un cambio de plan no
      // reescribe la facturación de meses anteriores.
      const monthRevenue = paidRows.reduce((sum, r) => sum + r.view.planAmountSeries[idx], 0);
      revenueSeries.push(monthRevenue);
      revenueMonthDetails.push({
        valueLabel: money(monthRevenue),
        clients: paidRows
          .map(r => this.toRow(r, `${money(r.view.planAmountSeries[idx])}/mes`))
          .sort((a, b) => a.name.localeCompare(b.name)),
      });

      const newRows = rows.filter(r => (r.client.contactDay ?? '').slice(0, 7) === ym);
      newClientsSeries.push(newRows.length);
      newClientsMonthDetails.push({
        valueLabel: `${newRows.length} cliente${newRows.length === 1 ? '' : 's'}`,
        clients: newRows
          .map(r => this.toRow(r, r.view.executiveName))
          .sort((a, b) => a.name.localeCompare(b.name)),
      });

      const churnedRows = churnRows.filter(r => formatYearMonth(new Date(r.client.deletedAt!)) === ym);
      churnSeries.push(churnedRows.length);
      // % de bajas del mes = bajas / clientes que había al arrancar el mes
      // (dados de alta antes de ese mes, o sin contactDay, y que no se habían
      // dado de baja todavía). Mismo criterio de "ya estaba" que el
      // crecimiento por ejecutivo.
      const startRows = [...rows, ...churnRows].filter(r => {
        const startYm = (r.client.contactDay ?? '').slice(0, 7);
        if (startYm && startYm >= ym) return false;
        return !r.client.deletedAt || formatYearMonth(new Date(r.client.deletedAt)) >= ym;
      });
      const clientsAtStart = startRows.length;
      const monthChurnPct = clientsAtStart ? (churnedRows.length / clientsAtStart) * 100 : null;
      const monthChurnPctLabel = monthChurnPct === null
        ? '—'
        : `${monthChurnPct.toLocaleString('es-AR', { maximumFractionDigits: 1 })}%`;
      const churnedClientRows = churnedRows
        .map(r => this.toRow(r, this.formatChurnDate(r.client.deletedAt!)))
        .sort((a, b) => a.name.localeCompare(b.name));
      churnMonthDetails.push({
        valueLabel: `${churnedRows.length} cliente${churnedRows.length === 1 ? '' : 's'}`,
        clients: churnedClientRows,
      });
      churnPctMonthDetails.push({
        valueLabel: `${monthChurnPctLabel} · ${churnedRows.length}/${clientsAtStart} cliente${clientsAtStart === 1 ? '' : 's'}`,
        clients: churnedClientRows,
        groups: this.buildChurnMonthGroups(startRows, churnedRows, churnColorByExec),
      });
    }

    // Porcentaje de bajas grupal: dados de baja / total de clientes que
    // pasaron alguna vez por el scope visible (activos + dados de baja).
    const everClients = rows.length + churnRows.length;
    const churnPct = everClients ? Math.round((churnRows.length / everClients) * 100) : 0;
    const churnExecutiveBars = this.buildChurnBars(rows, churnRows);

    const executiveGrowth = this.buildExecutiveGrowth(rows, monthYms);
    const executiveGoal = this.buildChartGoal(goal);
    const generalGoal = this.buildChartGoal(goal, executiveGrowth.length);

    return {
      hasData: true,
      totalClients: rows.length,
      activeClients: activeRows.length,
      inactiveClients: rows.length - activeRows.length,
      mrr,
      pendingTotal,
      collectedPct,
      monthLabels,
      revenueSeries,
      newClientsSeries,
      churnSeries,
      churnPct,
      churnedClients: churnRows.length,
      statusBars,
      rubroBars: this.buildBars(rows, r => r.client.rubro, () => 1, count => `${count} cliente${count === 1 ? '' : 's'}`),
      countryBars: this.buildBars(rows, r => r.client.country, () => 1, count => `${count} cliente${count === 1 ? '' : 's'}`),
      sexoBars: this.buildBars(rows, r => r.client.sexo, () => 1, count => `${count} cliente${count === 1 ? '' : 's'}`),
      planBars: this.buildBars(
        rows,
        r => r.client.plan,
        r => r.view.monthlyAmount,
        (value, count) => `${money(value)} · ${count} cliente${count === 1 ? '' : 's'}`,
      ),
      // Por ejecutivo no se pliega en "Otros": queremos ver a todos los
      // ejecutivos listados, no solo el top 8.
      executiveBars: this.buildBars(
        rows,
        r => r.view.executiveName,
        r => r.view.monthlyAmount,
        (value, count) => `${money(value)} · ${count} cliente${count === 1 ? '' : 's'}`,
        false,
      ),
      // Tiempo de vida promedio: mezcla activos y dados de baja (ver
      // LifeRow). Por rubro se expresa en meses/años (formatLifetime); por
      // ejecutivo, en días (pedido explícito), y tampoco se pliega, mismo
      // criterio que executiveBars.
      lifetimeRubroBars: this.buildAvgBars(lifeRows, lr => lr.row.client.rubro, lr => lr.months, formatLifetime),
      lifetimeExecutiveBars: this.buildAvgBars(lifeRows, lr => lr.row.view.executiveName, lr => lr.days, formatDays, false),
      churnExecutiveBars,
      lifetimeAvgDays,
      executiveGrowth,
      generalGrowth,
      executiveGoal,
      generalGoal,

      // Mismos grupos que los *Bars de arriba, pero sin plegar en "Otros" y
      // con el detalle de clientes de cada grupo, para el modal que se abre
      // al tocar el panel.
      statusGroups: this.buildGroupDetail(rows, r => r.view.statusLabel, () => 1,
        count => `${count} cliente${count === 1 ? '' : 's'}`, r => r.view.executiveName,
        label => this.statusGroupColor(label), STATUS_ORDER),
      rubroGroups: this.buildGroupDetail(rows, r => r.client.rubro, () => 1,
        count => `${count} cliente${count === 1 ? '' : 's'}`, r => r.client.plan || 'Sin plan'),
      countryGroups: this.buildGroupDetail(rows, r => r.client.country, () => 1,
        count => `${count} cliente${count === 1 ? '' : 's'}`, r => r.client.plan || 'Sin plan'),
      sexoGroups: this.buildGroupDetail(rows, r => r.client.sexo, () => 1,
        count => `${count} cliente${count === 1 ? '' : 's'}`, r => r.client.plan || 'Sin plan'),
      planGroups: this.buildGroupDetail(rows, r => r.client.plan, r => r.view.monthlyAmount,
        (value, count) => `${money(value)} · ${count} cliente${count === 1 ? '' : 's'}`,
        r => `${money(r.view.monthlyAmount)}/mes`),
      executiveGroups: this.buildGroupDetail(rows, r => r.view.executiveName, r => r.view.monthlyAmount,
        (value, count) => `${money(value)} · ${count} cliente${count === 1 ? '' : 's'}`,
        r => `${money(r.view.monthlyAmount)}/mes`),
      lifetimeRubroGroups: this.buildAvgGroupDetail(lifeRows, lr => lr.row.client.rubro, lr => lr.months, formatLifetime),
      lifetimeExecutiveGroups: this.buildAvgGroupDetail(lifeRows, lr => lr.row.view.executiveName, lr => lr.days, formatDays),
      churnExecutiveGroups,

      revenueMonthDetails,
      newClientsMonthDetails,
      churnMonthDetails,
      churnPctMonthDetails,

      // Detalle por cliente de cada tarjeta KPI, para el modal que se abre
      // al tocarlas.
      activeClientRows: activeRows
        .map(r => this.toRow(r, r.client.plan || 'Sin plan'))
        .sort((a, b) => a.name.localeCompare(b.name)),
      inactiveClientRows: rows
        .filter(r => !r.client.active)
        .map(r => this.toRow(r, r.client.plan || 'Sin plan'))
        .sort((a, b) => a.name.localeCompare(b.name)),
      payingClientRows: activeRows
        .filter(r => r.view.monthlyAmount > 0)
        .sort((a, b) => b.view.monthlyAmount - a.view.monthlyAmount)
        .map(r => this.toRow(r, `${money(r.view.monthlyAmount)}/mes`)),
      pendingClientRows: rows
        .filter(r => r.view.pendingAmount > 0)
        .sort((a, b) => b.view.pendingAmount - a.view.pendingAmount)
        .map(r =>
          this.toRow(
            r,
            `${money(r.view.pendingAmount)} · ${r.view.monthsPending} mes${r.view.monthsPending === 1 ? '' : 'es'}`,
          ),
        ),
      paidThisMonthRows: activeRows
        .filter(r => r.view.paymentSeries[r.view.paymentSeries.length - 1] === 1)
        .map(r => this.toRow(r, r.view.executiveName))
        .sort((a, b) => a.name.localeCompare(b.name)),
      unpaidThisMonthRows: activeRows
        .filter(r => r.view.paymentSeries[r.view.paymentSeries.length - 1] !== 1)
        .map(r => this.toRow(r, r.view.executiveName))
        .sort((a, b) => a.name.localeCompare(b.name)),
      // Detalle de la tarjeta KPI de tiempo de vida: todos los clientes con
      // contactDay cargado (activos y dados de baja), del más antiguo al más
      // nuevo.
      lifetimeClientRows: [...lifeRows]
        .sort((a, b) => b.days - a.days)
        .map(lr => this.toRow(lr.row, `${formatDays(lr.days)}${lr.churned ? ' · dado de baja' : ''}`)),
      // Clientes dados de baja, del más reciente al más antiguo.
      churnClientRows: [...churnRows]
        .sort((a, b) => new Date(b.client.deletedAt!).getTime() - new Date(a.client.deletedAt!).getTime())
        .map(r => this.toRow(r, this.formatChurnDate(r.client.deletedAt!))),
    };
  }

  // ---------------------------------------------------------------------
  // Modal de porcentaje de bajas con filtros (fecha, ejecutivo, plan, tipo
  // de campaña, rubro, país). Se calcula aparte del view-model porque se
  // recalcula cada vez que cambia un filtro.
  // ---------------------------------------------------------------------

  // Valores para los selects de filtro, a partir de todos los clientes
  // visibles (activos y dados de baja) más los planes configurados.
  buildChurnFilterOptions(executives: Executive[], plans: PlanConfig[]): ChurnFilterOptions {
    const execs = new Set<string>();
    const planNames = new Set<string>(plans.map(p => p.name));
    const rubros = new Set<string>();
    const countries = new Set<string>();
    executives.forEach(exec => {
      if (exec.clients.length) execs.add(exec.name);
      exec.clients.forEach(c => {
        if (c.plan?.trim()) planNames.add(c.plan.trim());
        if (c.rubro?.trim()) rubros.add(c.rubro.trim());
        if (c.country?.trim()) countries.add(c.country.trim());
      });
    });
    const sorted = (set: Set<string>) => [...set].sort((a, b) => a.localeCompare(b));
    return {
      executives: sorted(execs),
      plans: sorted(planNames),
      rubros: sorted(rubros),
      countries: sorted(countries),
    };
  }

  buildChurnReport(executives: Executive[], plans: PlanConfig[], filters: ChurnFilters): ChurnReport {
    const all: Row[] = [];
    executives.forEach(exec => {
      exec.clients.forEach(client => {
        all.push({ client, view: this.viewBuilder.build(client, exec.name, exec.squad, plans) });
      });
    });

    const norm = (v: string | null | undefined) => (v ?? '').trim();
    const filtered = all.filter(r => {
      const c = r.client;
      if (filters.executive && norm(r.view.executiveName) !== filters.executive) return false;
      if (filters.plan && norm(c.plan) !== filters.plan) return false;
      if (filters.rubro && norm(c.rubro) !== filters.rubro) return false;
      if (filters.country && norm(c.country) !== filters.country) return false;
      if (filters.campaignType) {
        const types = c.campaignTypes ?? [];
        if (filters.campaignType === NO_CAMPAIGN_TYPE ? types.length > 0 : !types.includes(filters.campaignType)) {
          return false;
        }
      }
      return true;
    });

    // Fecha local "YYYY-MM-DD" (comparable como string, igual que yearMonth).
    const ymd = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const today = ymd(new Date());
    let to = filters.to && filters.to < today ? filters.to : today;
    let from = filters.from;
    if (from && from > to) [from, to] = [to, from];

    const startYm = (r: Row) => norm(r.client.contactDay).slice(0, 7);
    const churnYm = (r: Row) => (r.client.deletedAt ? formatYearMonth(new Date(r.client.deletedAt)) : null);
    const churnDay = (r: Row) => (r.client.deletedAt ? ymd(new Date(r.client.deletedAt)) : null);

    // Clientes en cartera en algún momento del período: dados de alta antes
    // de que termine (o sin contactDay) y no dados de baja antes de que
    // arranque.
    const baseRows = filtered.filter(r => {
      const s = norm(r.client.contactDay).slice(0, 10);
      if (s && s > to) return false;
      const d = churnDay(r);
      return !d || !from || d >= from;
    });
    const churnedInRange = baseRows.filter(r => {
      const d = churnDay(r);
      return !!d && (!from || d >= from) && d <= to;
    });

    const pct = baseRows.length ? (churnedInRange.length / baseRows.length) * 100 : null;
    const pctLabel = pct === null ? '—' : `${pct.toLocaleString('es-AR', { maximumFractionDigits: 1 })}%`;

    const execKey = (r: Row) => [norm(r.view.executiveName) || 'Sin dato'];
    const planKey = (r: Row) => [norm(r.client.plan) || 'Sin plan'];
    const typeKey = (r: Row) => {
      const types = r.client.campaignTypes ?? [];
      if (!types.length) return ['Sin especificar'];
      return types.map(t => CAMPAIGN_TYPE_OPTIONS.find(o => o.value === t)?.label ?? t);
    };

    // Meses del desglose: del `from` al `to` (máx. 36) o, sin `from`, los
    // últimos 12 meses hasta `to`.
    const [toY, toM] = to.split('-').map(Number);
    const toDate = new Date(toY, toM - 1, 1);
    let monthsCount = 12;
    if (from) {
      const [fy, fm] = from.split('-').map(Number);
      monthsCount = Math.min(36, (toY - fy) * 12 + (toM - fm) + 1);
    }
    const monthLabels: string[] = [];
    const monthDetails: MonthDetail[] = [];
    const execColors = new Map(
      this.buildChurnBreakdown(baseRows, churnedInRange, execKey).map(b => [b.label, b.color]),
    );
    for (let i = monthsCount - 1; i >= 0; i--) {
      const d = new Date(toDate.getFullYear(), toDate.getMonth() - i, 1);
      const ym = formatYearMonth(d);
      monthLabels.push(d.toLocaleDateString('es-AR', { month: 'short', year: '2-digit' }));
      const churnedRows = filtered.filter(r => churnYm(r) === ym);
      const startRows = filtered.filter(r => {
        const s = startYm(r);
        if (s && s >= ym) return false;
        const dy = churnYm(r);
        return !dy || dy >= ym;
      });
      const monthPct = startRows.length ? (churnedRows.length / startRows.length) * 100 : null;
      const monthPctLabel = monthPct === null
        ? '—'
        : `${monthPct.toLocaleString('es-AR', { maximumFractionDigits: 1 })}%`;
      monthDetails.push({
        valueLabel: `${monthPctLabel} · ${churnedRows.length}/${startRows.length} cliente${startRows.length === 1 ? '' : 's'}`,
        clients: churnedRows
          .map(r => this.toRow(r, this.formatChurnDate(r.client.deletedAt!)))
          .sort((a, b) => a.name.localeCompare(b.name)),
        groups: this.buildChurnMonthGroups(startRows, churnedRows, execColors),
      });
    }

    return {
      pctLabel,
      churned: churnedInRange.length,
      base: baseRows.length,
      executiveBars: this.buildChurnBreakdown(baseRows, churnedInRange, execKey),
      planBars: this.buildChurnBreakdown(baseRows, churnedInRange, planKey),
      campaignTypeBars: this.buildChurnBreakdown(baseRows, churnedInRange, typeKey),
      monthLabels,
      monthDetails,
      churnedRows: [...churnedInRange]
        .sort((a, b) => (b.client.deletedAt ?? '').localeCompare(a.client.deletedAt ?? ''))
        .map(r => this.toRow(r, `${this.formatChurnDate(r.client.deletedAt!)} · ${norm(r.client.plan) || 'Sin plan'}`)),
    };
  }

  // % de bajas por grupo (bajas del grupo / clientes del grupo en el
  // período). `keysFn` devuelve varias claves cuando un cliente pertenece a
  // más de un grupo (tipos de campaña). La barra es relativa al peor grupo.
  private buildChurnBreakdown(baseRows: Row[], churnedRows: Row[], keysFn: (r: Row) => string[]): BarItem[] {
    const totals = new Map<string, number>();
    const churned = new Map<string, number>();
    baseRows.forEach(r => keysFn(r).forEach(k => totals.set(k, (totals.get(k) ?? 0) + 1)));
    churnedRows.forEach(r => keysFn(r).forEach(k => churned.set(k, (churned.get(k) ?? 0) + 1)));
    const entries = [...totals.entries()].map(([key, total]) => {
      const c = churned.get(key) ?? 0;
      return { key, total, churned: c, pct: (c / total) * 100 };
    });
    entries.sort((a, b) => b.pct - a.pct || b.total - a.total || a.key.localeCompare(b.key));
    const max = Math.max(...entries.map(e => e.pct), 0);
    return entries.map((e, i) => ({
      label: e.key,
      value: e.pct,
      secondary: `${e.pct.toLocaleString('es-AR', { maximumFractionDigits: 1 })}% · ${e.churned}/${e.total}`,
      pct: max ? Math.round((e.pct / max) * 100) : 0,
      color: SERIES_COLORS[i % SERIES_COLORS.length],
    }));
  }

  // Arma una fila de detalle a partir de una Row, con el texto secundario ya
  // formateado por el caller (monto del plan, deuda pendiente, plan, etc.).
  private toRow(row: Row, secondary: string): ClientDetailRow {
    return {
      id: row.client.id,
      name: clientDisplayName(row.client),
      executiveName: row.view.executiveName,
      status: row.view.status,
      statusLabel: row.view.statusLabel,
      secondary,
      link: row.client.linkOverride ?? null,
    };
  }

  // Fecha de baja formateada para el detalle del gráfico de bajas, ej. "12 mar 2026".
  private formatChurnDate(deletedAt: string): string {
    return new Date(deletedAt).toLocaleDateString('es-AR', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  private statusBar(label: string, count: number, total: number, color: string): BarItem {
    return {
      label,
      value: count,
      secondary: `${count} cliente${count === 1 ? '' : 's'}`,
      pct: total ? Math.round((count / total) * 100) : 0,
      color,
    };
  }

  // Agrupa filas por una clave (rubro, país, plan, ejecutivo…), suma un valor
  // por grupo (conteo o $ del plan) y arma las barras ya ordenadas de mayor a
  // menor. Del 9° grupo en adelante se pliega en "Otros" en vez de generar un
  // color más (regla fija de la paleta categórica).
  private buildBars(
    rows: Row[],
    keyFn: (row: Row) => string | null,
    valueFn: (row: Row) => number,
    formatSecondary: (value: number, count: number) => string,
    foldExtra = true,
  ): BarItem[] {
    const values = new Map<string, number>();
    const counts = new Map<string, number>();
    rows.forEach(row => {
      const key = (keyFn(row) ?? '').trim() || 'Sin dato';
      values.set(key, (values.get(key) ?? 0) + valueFn(row));
      counts.set(key, (counts.get(key) ?? 0) + 1);
    });

    const entries = [...values.entries()].sort((a, b) => b[1] - a[1]);
    let top = entries;
    if (foldExtra) {
      top = entries.slice(0, MAX_SERIES - 1);
      const rest = entries.slice(MAX_SERIES - 1);
      if (rest.length === 1) {
        top.push(rest[0]);
      } else if (rest.length > 1) {
        const restValue = rest.reduce((sum, [, v]) => sum + v, 0);
        const restCount = rest.reduce((sum, [key]) => sum + (counts.get(key) ?? 0), 0);
        counts.set('Otros', restCount);
        top.push(['Otros', restValue]);
      }
    }

    const max = Math.max(...top.map(([, v]) => v), 1);
    return top.map(([label, value], i) => ({
      label,
      value,
      secondary: formatSecondary(value, counts.get(label) ?? 0),
      pct: Math.round((value / max) * 100),
      color: label === 'Otros' ? OTHER_COLOR : SERIES_COLORS[i % SERIES_COLORS.length],
    }));
  }

  // Igual que buildBars, pero el valor de cada grupo es un promedio (tiempo
  // de vida) en vez de una suma: sumar "14 meses" + "8 meses" no dice nada.
  // El grupo plegado en "Otros" también es un promedio, ponderado por
  // cantidad de clientes del resto. `valueFn` extrae la unidad a promediar
  // (meses o días, según el panel) y `formatValue` la formatea para el texto
  // secundario.
  private buildAvgBars(
    lifeRows: LifeRow[],
    keyFn: (row: LifeRow) => string | null,
    valueFn: (row: LifeRow) => number,
    formatValue: (value: number) => string,
    foldExtra = true,
  ): BarItem[] {
    const sums = new Map<string, number>();
    const counts = new Map<string, number>();
    lifeRows.forEach(lr => {
      const key = (keyFn(lr) ?? '').trim() || 'Sin dato';
      sums.set(key, (sums.get(key) ?? 0) + valueFn(lr));
      counts.set(key, (counts.get(key) ?? 0) + 1);
    });

    const entries = [...sums.entries()].map(([key, sum]) => ({ key, sum, count: counts.get(key) ?? 1 }));
    entries.sort((a, b) => b.sum / b.count - a.sum / a.count);

    let top = entries;
    if (foldExtra) {
      top = entries.slice(0, MAX_SERIES - 1);
      const rest = entries.slice(MAX_SERIES - 1);
      if (rest.length === 1) {
        top.push(rest[0]);
      } else if (rest.length > 1) {
        const restSum = rest.reduce((s, e) => s + e.sum, 0);
        const restCount = rest.reduce((s, e) => s + e.count, 0);
        top.push({ key: 'Otros', sum: restSum, count: restCount });
      }
    }

    const avgs = top.map(e => Math.round(e.sum / e.count));
    const max = Math.max(...avgs, 1);
    return top.map((e, i) => {
      const avg = Math.round(e.sum / e.count);
      return {
        label: e.key,
        value: avg,
        secondary: `${formatValue(avg)} prom. · ${e.count} cliente${e.count === 1 ? '' : 's'}`,
        pct: Math.round((avg / max) * 100),
        color: e.key === 'Otros' ? OTHER_COLOR : SERIES_COLORS[i % SERIES_COLORS.length],
      };
    });
  }

  // Porcentaje de bajas por ejecutivo: dados de baja / (activos + dados de
  // baja) de ese ejecutivo. A diferencia de buildAvgBars el valor ya es un
  // porcentaje (0-100), así que `pct` se usa directo para el ancho de la
  // barra en vez de escalar contra el máximo del grupo: una barra al 10%
  // debe verse angosta, no "la más grande de este panel". No se pliega en
  // "Otros", mismo criterio que executiveBars.
  private buildChurnBars(rows: Row[], churnRows: Row[]): BarItem[] {
    const totalByExec = new Map<string, number>();
    const churnByExec = new Map<string, number>();
    rows.forEach(r => {
      const key = (r.view.executiveName ?? '').trim() || 'Sin dato';
      totalByExec.set(key, (totalByExec.get(key) ?? 0) + 1);
    });
    churnRows.forEach(r => {
      const key = (r.view.executiveName ?? '').trim() || 'Sin dato';
      totalByExec.set(key, (totalByExec.get(key) ?? 0) + 1);
      churnByExec.set(key, (churnByExec.get(key) ?? 0) + 1);
    });

    const entries = [...totalByExec.entries()].map(([key, total]) => {
      const churned = churnByExec.get(key) ?? 0;
      const churnPct = total ? Math.round((churned / total) * 100) : 0;
      return { key, total, churned, churnPct };
    });
    entries.sort((a, b) => b.churnPct - a.churnPct);

    return entries.map((e, i) => ({
      label: e.key,
      value: e.churnPct,
      secondary: `${e.churnPct}% · ${e.churned}/${e.total} cliente${e.total === 1 ? '' : 's'}`,
      pct: e.churnPct,
      color: SERIES_COLORS[i % SERIES_COLORS.length],
    }));
  }

  // Detalle del panel de porcentaje de bajas por ejecutivo: a diferencia de
  // buildGroupDetail, `clients` no lista todos los clientes del ejecutivo
  // sino solo los que dio de baja (lo relevante para este panel).
  private buildChurnGroupDetail(rows: Row[], churnRows: Row[]): GroupDetail[] {
    const totalByExec = new Map<string, number>();
    const churnedRowsByExec = new Map<string, Row[]>();
    rows.forEach(r => {
      const key = (r.view.executiveName ?? '').trim() || 'Sin dato';
      totalByExec.set(key, (totalByExec.get(key) ?? 0) + 1);
    });
    churnRows.forEach(r => {
      const key = (r.view.executiveName ?? '').trim() || 'Sin dato';
      totalByExec.set(key, (totalByExec.get(key) ?? 0) + 1);
      if (!churnedRowsByExec.has(key)) churnedRowsByExec.set(key, []);
      churnedRowsByExec.get(key)!.push(r);
    });

    const entries = [...totalByExec.entries()].map(([key, total]) => {
      const churnedList = churnedRowsByExec.get(key) ?? [];
      const churnPct = total ? Math.round((churnedList.length / total) * 100) : 0;
      return { key, total, churnedList, churnPct };
    });
    entries.sort((a, b) => b.churnPct - a.churnPct);

    return entries.map((e, i) => ({
      label: e.key,
      secondary: `${e.churnPct}% · ${e.churnedList.length}/${e.total} cliente${e.total === 1 ? '' : 's'}`,
      pct: e.churnPct,
      color: SERIES_COLORS[i % SERIES_COLORS.length],
      clients: e.churnedList
        .map(r => this.toRow(r, this.formatChurnDate(r.client.deletedAt!)))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }));
  }

  // Objetivo ya formateado para pasarle a un gráfico de crecimiento. El
  // valor cargado (ver DashboardGoal) es "clientes objetivo por ejecutivo":
  // sin executivesCount se marca tal cual (gráfico por ejecutivo); con
  // executivesCount se escala para ser comparable contra un total sumado
  // (gráfico general). Se calcula una única vez por emisión de vm$ y no en
  // el template: un getter/método llamado desde el binding devolvería un
  // objeto nuevo en cada ciclo de detección de cambios y, al ser `goal` un
  // @Input de un componente hijo, eso dispara NG0103 (loop infinito).
  // Porcentaje de bajas de un mes por ejecutivo: bajas de ese ejecutivo en
  // el mes / clientes que tenía al arrancar el mes (mismo criterio que el %
  // mensual general). Aparecen todos los ejecutivos con clientes al arrancar
  // el mes, aunque no hayan tenido bajas, para poder compararlos. La barra es
  // relativa al peor ejecutivo del mes (mismo criterio que buildBars), porque
  // los porcentajes mensuales suelen ser chicos y no se verían.
  private buildChurnMonthGroups(startRows: Row[], churnedRows: Row[], colorByExec: Map<string, string>): GroupDetail[] {
    const execKey = (r: Row) => (r.view.executiveName ?? '').trim() || 'Sin dato';
    const totalByExec = new Map<string, number>();
    const churnedRowsByExec = new Map<string, Row[]>();
    startRows.forEach(r => {
      const key = execKey(r);
      totalByExec.set(key, (totalByExec.get(key) ?? 0) + 1);
    });
    churnedRows.forEach(r => {
      const key = execKey(r);
      if (!churnedRowsByExec.has(key)) churnedRowsByExec.set(key, []);
      churnedRowsByExec.get(key)!.push(r);
    });

    const entries = [...totalByExec.entries()].map(([key, total]) => {
      const churnedList = churnedRowsByExec.get(key) ?? [];
      return { key, total, churnedList, churnPct: (churnedList.length / total) * 100 };
    });
    entries.sort((a, b) => b.churnPct - a.churnPct || a.key.localeCompare(b.key));
    const max = Math.max(...entries.map(e => e.churnPct), 0);

    return entries.map((e, i) => ({
      label: e.key,
      secondary: `${e.churnPct.toLocaleString('es-AR', { maximumFractionDigits: 1 })}% · ${e.churnedList.length}/${e.total} cliente${e.total === 1 ? '' : 's'}`,
      pct: max ? Math.round((e.churnPct / max) * 100) : 0,
      color: colorByExec.get(e.key) ?? SERIES_COLORS[i % SERIES_COLORS.length],
      clients: e.churnedList
        .map(r => this.toRow(r, this.formatChurnDate(r.client.deletedAt!)))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }));
  }

  private buildChartGoal(goal: DashboardGoal | null, executivesCount = 1): ChartGoal | null {
    if (!goal) return null;
    return {
      value: goal.targetClients * Math.max(executivesCount, 1),
      monthLabel: formatGoalMonth(goal.targetMonth),
    };
  }

  // Crecimiento acumulado de clientes por ejecutivo: para cada mes de
  // monthYms (más viejo → más nuevo), cuántos clientes tenía ya sumados el
  // ejecutivo (contactDay antes de la ventana cuenta como "ya estaba", igual
  // que un contactDay vacío/desconocido). A diferencia de buildBars no se
  // pliega ningún ejecutivo en "Otros": queremos ver a todos a detalle, y el
  // hover del gráfico ya despeja cuál línea es cuál aunque los colores se
  // repitan del 9° ejecutivo en adelante.
  private buildExecutiveGrowth(rows: Row[], monthYms: string[]): LineSeries[] {
    if (monthYms.length === 0) return [];
    const windowStartYm = monthYms[0];

    const byExec = new Map<string, Row[]>();
    rows.forEach(row => {
      const key = (row.view.executiveName ?? '').trim() || 'Sin dato';
      if (!byExec.has(key)) byExec.set(key, []);
      byExec.get(key)!.push(row);
    });

    const ranked = [...byExec.entries()].sort((a, b) => b[1].length - a[1].length);

    const cumulativeSeries = (execRows: Row[]): number[] => {
      const baseline = execRows.filter(r => {
        const ym = (r.client.contactDay ?? '').slice(0, 7);
        return !ym || ym < windowStartYm;
      }).length;
      let running = baseline;
      return monthYms.map(ym => {
        running += execRows.filter(r => (r.client.contactDay ?? '').slice(0, 7) === ym).length;
        return running;
      });
    };

    return ranked.map(([label, execRows], i) => ({
      label,
      color: SERIES_COLORS[i % SERIES_COLORS.length],
      data: cumulativeSeries(execRows),
    }));
  }

  // Misma agrupación que buildBars, pero sin plegar el 9° grupo en adelante
  // en "Otros" y devolviendo, por grupo, la lista de clientes que lo
  // componen (para el acordeón del modal de detalle de cada panel).
  private buildGroupDetail(
    rows: Row[],
    keyFn: (row: Row) => string | null,
    valueFn: (row: Row) => number,
    formatSecondary: (value: number, count: number) => string,
    rowSecondary: (row: Row) => string,
    // Por defecto el color de cada grupo depende de su posición en el
    // ranking (igual que buildBars). El semáforo necesita en cambio un color
    // fijo por etiqueta (Verde/Amarillo/Rojo), sea cual sea el orden, para
    // no desentonar con los puntos de estado de cada cliente ni con el panel
    // plegado: se le pasa colorFn para eso.
    colorFn?: (label: string, index: number) => string,
    // Por defecto los grupos se ordenan por cantidad (igual que buildBars).
    // El semáforo necesita en cambio un orden fijo (Verde, Amarillo, Rojo)
    // sea cual sea la cantidad de clientes en cada uno.
    labelOrder?: string[],
  ): GroupDetail[] {
    const groups = new Map<string, Row[]>();
    rows.forEach(row => {
      const key = (keyFn(row) ?? '').trim() || 'Sin dato';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row);
    });

    const entries = [...groups.entries()]
      .map(([label, groupRows]) => ({ label, groupRows, value: groupRows.reduce((sum, r) => sum + valueFn(r), 0) }))
      .sort((a, b) => labelOrder
        ? labelOrder.indexOf(a.label) - labelOrder.indexOf(b.label)
        : b.value - a.value);

    const max = Math.max(...entries.map(e => e.value), 1);
    return entries.map((e, i) => ({
      label: e.label,
      secondary: formatSecondary(e.value, e.groupRows.length),
      pct: Math.round((e.value / max) * 100),
      color: colorFn ? colorFn(e.label, i) : SERIES_COLORS[i % SERIES_COLORS.length],
      clients: e.groupRows
        .map(r => this.toRow(r, rowSecondary(r)))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }));
  }

  // Mismo color por etiqueta que usan statusBars y app-status-dot, para que
  // el semáforo no cambie de color según el orden del ranking al expandirlo.
  private static readonly STATUS_COLORS: Record<string, string> = {
    Verde: 'var(--verde)',
    Amarillo: 'var(--naranja)',
    Rojo: 'var(--rojo)',
  };

  private statusGroupColor(label: string): string {
    return DashboardViewBuilder.STATUS_COLORS[label] ?? OTHER_COLOR;
  }

  // Igual que buildGroupDetail, pero para el tiempo de vida: el detalle de
  // cada cliente muestra su tiempo de vida (y si ya se dio de baja) en vez de
  // un monto o una cantidad. `valueFn`/`formatValue` son la misma unidad
  // (meses o días) que usa buildAvgBars para este mismo panel.
  private buildAvgGroupDetail(
    lifeRows: LifeRow[],
    keyFn: (row: LifeRow) => string | null,
    valueFn: (row: LifeRow) => number,
    formatValue: (value: number) => string,
  ): GroupDetail[] {
    const groups = new Map<string, LifeRow[]>();
    lifeRows.forEach(lr => {
      const key = (keyFn(lr) ?? '').trim() || 'Sin dato';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(lr);
    });

    const entries = [...groups.entries()]
      .map(([label, groupLifeRows]) => ({
        label,
        groupLifeRows,
        avg: Math.round(groupLifeRows.reduce((sum, lr) => sum + valueFn(lr), 0) / groupLifeRows.length),
      }))
      .sort((a, b) => b.avg - a.avg);

    const max = Math.max(...entries.map(e => e.avg), 1);
    return entries.map((e, i) => ({
      label: e.label,
      secondary: `${formatValue(e.avg)} prom. · ${e.groupLifeRows.length} cliente${e.groupLifeRows.length === 1 ? '' : 's'}`,
      pct: Math.round((e.avg / max) * 100),
      color: SERIES_COLORS[i % SERIES_COLORS.length],
      clients: e.groupLifeRows
        .map(lr => this.toRow(lr.row, `${formatValue(valueFn(lr))}${lr.churned ? ' · dado de baja' : ''}`))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }));
  }

  private emptyViewModel(generalGrowth: number[] = [], goal: DashboardGoal | null = null): DashboardViewModel {
    return {
      hasData: false,
      totalClients: 0,
      activeClients: 0,
      inactiveClients: 0,
      mrr: 0,
      pendingTotal: 0,
      collectedPct: 0,
      monthLabels: [],
      revenueSeries: [],
      newClientsSeries: [],
      churnSeries: [],
      churnPct: 0,
      churnedClients: 0,
      statusBars: [],
      rubroBars: [],
      planBars: [],
      executiveBars: [],
      countryBars: [],
      sexoBars: [],
      lifetimeRubroBars: [],
      lifetimeExecutiveBars: [],
      churnExecutiveBars: [],
      lifetimeAvgDays: 0,
      executiveGrowth: [],
      generalGrowth,
      executiveGoal: this.buildChartGoal(goal),
      generalGoal: this.buildChartGoal(goal),
      activeClientRows: [],
      inactiveClientRows: [],
      payingClientRows: [],
      pendingClientRows: [],
      paidThisMonthRows: [],
      unpaidThisMonthRows: [],
      lifetimeClientRows: [],
      churnClientRows: [],
      statusGroups: [],
      rubroGroups: [],
      planGroups: [],
      executiveGroups: [],
      countryGroups: [],
      sexoGroups: [],
      lifetimeRubroGroups: [],
      lifetimeExecutiveGroups: [],
      churnExecutiveGroups: [],
      revenueMonthDetails: [],
      newClientsMonthDetails: [],
      churnMonthDetails: [],
      churnPctMonthDetails: [],
    };
  }
}
