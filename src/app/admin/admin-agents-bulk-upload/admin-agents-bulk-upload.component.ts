import { CommonModule } from '@angular/common';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Component, NgZone, OnDestroy, OnInit } from '@angular/core';
import { animate, style, transition, trigger } from '@angular/animations';
import { FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { ToastrService } from 'ngx-toastr';
import { environment } from '../../../environments/environment';

interface BulkUploadResponse {
  message: string;
  uploadId: string;
}

interface BulkUploadErrorReport {
  time: string;
  uploadId: string;
}

interface BulkUploadErrorReportsResponse {
  data: BulkUploadErrorReport[];
  totalCount: number;
}

@Component({
  selector: 'app-admin-agents-bulk-upload',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule],
  templateUrl: './admin-agents-bulk-upload.component.html',
  styleUrl: './admin-agents-bulk-upload.component.css',
  animations: [
    trigger('historyPanel', [
      transition(':enter', [
        style({ opacity: 0, transform: 'translateX(20px)' }),
        animate(
          '360ms cubic-bezier(0.2, 0.75, 0.25, 1)',
          style({ opacity: 1, transform: 'translateX(0)' }),
        ),
      ]),
      transition(':leave', [
        animate('220ms ease-in', style({ opacity: 0, transform: 'translateX(12px)' })),
      ]),
    ]),
  ],
})
export class AdminAgentsBulkUploadComponent implements OnInit, OnDestroy {
  readonly baseUrl = environment.BASE_URL;
  selectedFile: File | null = null;
  isUploading = false;
  uploadId: string | null = null;
  private uploadEventsController?: AbortController;

  showHistory = false;
  startDate = '';
  endDate = '';
  errorReports: BulkUploadErrorReport[] = [];
  isHistoryLoading = false;
  historyError = '';
  downloadingReportIds = new Set<string>();
  offset = 0;
  limit = 10;
  totalCount = 0;
  sortOrder: 'ASC' | 'DESC' = 'DESC';

  constructor(
    private readonly httpClient: HttpClient,
    private readonly toastr: ToastrService,
    private readonly ngZone: NgZone,
  ) {}

  ngOnInit(): void {
    const end = new Date();
    const start = new Date(end);
    start.setDate(start.getDate() - 7);
    this.startDate = this.toLocalInput(start);
    this.endDate = this.toLocalInput(end);
    this.subscribeToUploadEvents();
  }

  ngOnDestroy(): void {
    this.uploadEventsController?.abort();
  }

  private subscribeToUploadEvents(): void {
    const token = sessionStorage.getItem('moneyfi.auth');
    if (!token) return;

    const controller = new AbortController();
    this.uploadEventsController = controller;
    void this.connectToUploadEvents(token, controller.signal);
  }

  private async connectToUploadEvents(token: string, signal: AbortSignal): Promise<void> {
    const url =
      `${this.baseUrl}/api/v1/transaction/sse-notifications/subscribe/admin/bulk-upload/events` +
      `?token=${encodeURIComponent(token)}`;
    let retryDelay = 3000;

    while (!signal.aborted) {
      try {
        const response = await fetch(url, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
          },
          signal,
        });
        if (!response.ok) {
          throw new Error(`Bulk upload SSE request failed with status ${response.status}`);
        }
        if (!response.body) {
          throw new Error('Bulk upload SSE response has no readable body');
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let boundary = /\r?\n\r?\n/.exec(buffer);
          while (boundary) {
            const eventBlock = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            this.handleUploadSseEvent(eventBlock, (delay) => {
              retryDelay = delay;
            });
            boundary = /\r?\n\r?\n/.exec(buffer);
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        console.error('Bulk upload SSE error', error);
      }

      if (!signal.aborted) {
        await new Promise((resolve) => window.setTimeout(resolve, retryDelay));
      }
    }
  }

  private handleUploadSseEvent(
    eventBlock: string,
    setRetryDelay: (delay: number) => void,
  ): void {
    let eventType = '';
    const data: string[] = [];

    for (const line of eventBlock.split(/\r\n|\n|\r/)) {
      if (line.startsWith('event:')) {
        eventType = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      } else if (line.startsWith('retry:')) {
        const delay = Number(line.slice(6).trim());
        if (Number.isFinite(delay) && delay >= 0) setRetryDelay(delay);
      }
    }

    if (
      data.length > 0 &&
      (!eventType || eventType === 'message' || eventType === 'BULK_UPLOAD_STATUS')
    ) {
      this.ngZone.run(() =>
        this.toastr.info(data.join('\n'), 'Bulk upload update', {
          timeOut: 0,
          extendedTimeOut: 0,
          closeButton: true,
          tapToDismiss: false,
        }),
      );
    }
  }

  private toLocalInput(date: Date): string {
    const pad = (value: number) => value.toString().padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
      `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    const fileName = file.name.toLocaleLowerCase().endsWith('.csv')
      ? file.name
      : `${file.name}.csv`;
    this.selectedFile =
      fileName === file.name
        ? file
        : new File([file], fileName, { type: file.type, lastModified: file.lastModified });
    this.uploadId = null;
  }

  clearFile(fileInput: HTMLInputElement): void {
    this.selectedFile = null;
    this.uploadId = null;
    fileInput.value = '';
  }

  toggleHistory(): void {
    this.showHistory = !this.showHistory;
    if (this.showHistory) {
      this.offset = 0;
      this.loadErrorReports();
    }
  }

  searchErrorReports(): void {
    this.offset = 0;
    this.loadErrorReports();
  }

  changeLimit(): void {
    this.limit = Number(this.limit);
    this.offset = 0;
    this.loadErrorReports();
  }

  toggleSortOrder(): void {
    this.sortOrder = this.sortOrder === 'DESC' ? 'ASC' : 'DESC';
    this.offset = 0;
    this.loadErrorReports();
  }

  nextPage(): void {
    if (this.offset + this.limit < this.totalCount) {
      this.offset += this.limit;
      this.loadErrorReports();
    }
  }

  previousPage(): void {
    if (this.offset > 0) {
      this.offset = Math.max(0, this.offset - this.limit);
      this.loadErrorReports();
    }
  }

  get startRecord(): number {
    return this.totalCount === 0 ? 0 : this.offset + 1;
  }

  get endRecord(): number {
    return Math.min(this.offset + this.limit, this.totalCount);
  }

  private loadErrorReports(): void {
    if (!this.startDate || !this.endDate) {
      this.errorReports = [];
      this.totalCount = 0;
      this.historyError = 'Please select both start and end date.';
      return;
    }
    if (new Date(this.startDate) > new Date(this.endDate)) {
      this.errorReports = [];
      this.totalCount = 0;
      this.historyError = 'Start date cannot be after end date.';
      return;
    }

    const startDate = this.startDate.length === 16 ? `${this.startDate}:00` : this.startDate;
    const endDate = this.endDate.length === 16 ? `${this.endDate}:00` : this.endDate;
    const params = new HttpParams()
      .set('startDate', startDate)
      .set('endDate', endDate)
      .set('offset', this.offset)
      .set('limit', this.limit)
      .set('sortBy', 'created_at')
      .set('sortOrder', this.sortOrder);

    this.historyError = '';
    this.isHistoryLoading = true;
    this.httpClient
      .get<BulkUploadErrorReportsResponse>(
        `${this.baseUrl}/api/v1/transaction/admin/bulk-upload/error-details`,
        { params },
      )
      .subscribe({
        next: (response) => {
          this.errorReports = response.data ?? [];
          this.totalCount = response.totalCount ?? 0;
          this.isHistoryLoading = false;
        },
        error: () => {
          this.errorReports = [];
          this.totalCount = 0;
          this.historyError = 'Failed to load bulk upload error reports.';
          this.isHistoryLoading = false;
        },
      });
  }

  isDownloadingReport(uploadId: string): boolean {
    return this.downloadingReportIds.has(uploadId);
  }

  downloadErrorReport(uploadId: string): void {
    if (!uploadId || this.isDownloadingReport(uploadId)) return;

    this.downloadingReportIds.add(uploadId);
    const params = new HttpParams().set('uploadId', uploadId);
    this.httpClient
      .get(`${this.baseUrl}/api/v1/transaction/admin/bulk-upload/error-report`, {
        params,
        observe: 'response',
        responseType: 'blob',
      })
      .subscribe({
        next: (response) => {
          this.downloadingReportIds.delete(uploadId);
          if (!response.body) {
            this.toastr.error('The error report was empty');
            return;
          }

          const fileName =
            this.getReportFileName(response.headers.get('Content-Disposition')) ??
            `bulk-upload-error-report-${uploadId}.xlsx`;
          const objectUrl = window.URL.createObjectURL(response.body);
          const downloadLink = document.createElement('a');
          downloadLink.href = objectUrl;
          downloadLink.download = fileName;
          document.body.appendChild(downloadLink);
          downloadLink.click();
          document.body.removeChild(downloadLink);
          window.URL.revokeObjectURL(objectUrl);
        },
        error: () => {
          this.downloadingReportIds.delete(uploadId);
          this.toastr.error('Failed to download the error report');
        },
      });
  }

  private getReportFileName(contentDisposition: string | null): string | null {
    if (!contentDisposition) return null;
    const match = /filename\s*=\s*"?([^";]+)"?/i.exec(contentDisposition);
    const fileName = match?.[1]?.trim();
    return fileName || null;
  }

  uploadFile(): void {
    if (!this.selectedFile || this.isUploading) return;

    const formData = new FormData();
    formData.append('file', this.selectedFile);
    const params = new HttpParams().set('role', 'CUSTOMER_CARE');

    this.isUploading = true;
    this.uploadId = null;
    this.httpClient
      .post<BulkUploadResponse>(
        `${this.baseUrl}/api/v1/transaction/admin/bulk-upload`,
        formData,
        { params },
      )
      .subscribe({
        next: (response) => {
          this.isUploading = false;
          this.uploadId = response.uploadId;
          this.toastr.success(response.message || 'Bulk upload initiated successfully');
        },
        error: () => {
          this.isUploading = false;
          this.toastr.error('Failed to start the bulk upload');
        },
      });
  }
}
