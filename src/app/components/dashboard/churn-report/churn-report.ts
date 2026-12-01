import { Component, OnInit } from '@angular/core';
import { BehaviorSubject, Observable, combineLatest } from 'rxjs';
import { map } from 'rxjs/operators';
import { CAMPAIGN_TYPE_OPTIONS, ExecutivesService } from '../../../services/executives';
import { ConfigService } from '../../../services/config';
import { DashboardViewBuilder } from '../../../services/dashboard-view-builder';
import {
  ChurnFilterOptions,
  ChurnFilters,
  ChurnReport,
  EMPTY_CHURN_FILTERS,
  NO_CAMPAIGN_TYPE,
} from '../../../models/dashboard.model';

// Contenido del modal "Porcentaje de bajas": filtros (período, ejecutivo,
// plan, tipo de campaña, rubro, país) y el % de bajas recalculado con ellos,
// desglosado por ejecutivo, plan, tipo de campaña y mes.
@Component({
  selector: 'app-dashboard-churn-report',
  standalone: false,
  templateUrl: './churn-report.html',
  styleUrl: './churn-report.scss',
})
export class DashboardChurnReport implements OnInit {
  readonly campaignTypeOptions = CAMPAIGN_TYPE_OPTIONS;
  readonly noCampaignType = NO_CAMPAIGN_TYPE;

  filters: ChurnFilters = { ...EMPTY_CHURN_FILTERS };
  private filters$ = new BehaviorSubject<ChurnFilters>(this.filters);

  options$!: Observable<ChurnFilterOptions>;
  report$!: Observable<ChurnReport>;

  constructor(
    private executivesService: ExecutivesService,
    private configService: ConfigService,
    private viewBuilder: DashboardViewBuilder,
  ) {}

  ngOnInit(): void {
    const source$ = combineLatest([this.executivesService.executives$, this.configService.plans$]);
    this.options$ = source$.pipe(
      map(([executives, plans]) => this.viewBuilder.buildChurnFilterOptions(executives, plans)),
    );
    this.report$ = combineLatest([source$, this.filters$]).pipe(
      map(([[executives, plans], filters]) => this.viewBuilder.buildChurnReport(executives, plans, filters)),
    );
  }

  setFilter(key: keyof ChurnFilters, value: string): void {
    this.filters = { ...this.filters, [key]: value };
    this.filters$.next(this.filters);
  }

  // Abre el calendario al tocar cualquier parte del campo, no solo el ícono.
  openPicker(event: Event): void {
    const input = event.target as HTMLInputElement;
    try {
      input.showPicker?.();
    } catch {
      // Navegadores sin showPicker: queda el comportamiento nativo.
    }
  }

  get hasFilters(): boolean {
    return Object.values(this.filters).some(v => !!v);
  }

  clear(): void {
    this.filters = { ...EMPTY_CHURN_FILTERS };
    this.filters$.next(this.filters);
  }
}
