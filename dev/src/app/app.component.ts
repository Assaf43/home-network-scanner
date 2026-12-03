import { Component, DestroyRef, inject } from '@angular/core';

import { NetworkService } from './core/network.service';
import { HeaderComponent } from './header/header.component';
import { DeviceTableComponent } from './device-table/device-table.component';
import { KpiCardsComponent } from './kpi-cards/kpi-cards.component';
import { LockCardComponent } from './lock-card/lock-card.component';
import { LockNoticeComponent } from './lock-notice/lock-notice.component';
import { NetworkQuestionComponent } from './network-question/network-question.component';
import { OutsideBannerComponent } from './outside-banner/outside-banner.component';
import { SecondNetworkComponent } from './second-network/second-network.component';
import { TopologyComponent } from './topology/topology.component';

@Component({
  selector: 'app-root',
  imports: [
    HeaderComponent,
    OutsideBannerComponent,
    KpiCardsComponent,
    TopologyComponent,
    DeviceTableComponent,
    NetworkQuestionComponent,
    SecondNetworkComponent,
    LockCardComponent,
    LockNoticeComponent,
  ],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
})
export class AppComponent {
  private readonly network = inject(NetworkService);

  /** The question is open: the dashboard behind it is inert and dimmed by the veil. */
  protected readonly asking = this.network.asking;
  /** The second-network question is open over the home screen (inert behind it, still updating). */
  protected readonly askingSecond = this.network.askingSecond;
  /** An Outside look is on screen: the banner and the Outside footer. */
  protected readonly outside = this.network.outside;
  /** The lock is on but the app opened without it: the notice above the Outside banner. */
  protected readonly lockNotice = this.network.lockNotice;
  /**
   * `locked`: only the lock card (the dashboard is not rendered at all); `checking`: nothing until
   * the lock state is known; `open`: the dashboard.
   */
  protected readonly access = this.network.access;

  constructor() {
    const network = this.network;
    // Asks the lock first; the scan timer and the saved speed result start once it allows.
    void network.start();
    inject(DestroyRef).onDestroy(() => network.stop());
  }
}
