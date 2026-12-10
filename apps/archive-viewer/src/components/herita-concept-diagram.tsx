const DIAGRAM_COPY = {
  figureLabel: 'herita のコンセプト図',
  sourceTitle: '業務システム',
  sourceSub: 'kintone など',
  arrowExport: '取り出す',
  fileTitle: 'herita ファイル',
  fileItems: ['データ', '添付', 'つながり'] as const,
  storageNote: 'PC や社内ストレージに保管',
  arrowOpen: '開くだけ',
  viewerBadge: 'この画面',
  viewerTitle: 'いつでも検索・閲覧',
  viewerBenefit1: '元の契約なしで閲覧',
  viewerBenefit2: 'データは外に送らない',
} as const;

/**
 * herita のコンセプトを専門用語なしで一目で伝える概念図。
 * - 「業務システム → herita ファイル（手元に保管）→ いつでも検索・閲覧（この画面）」の3ステップのみに絞る
 * - herita ビューアーの意味トークンのみを使い、ライト / ダーク / 印刷へ自動追従する
 */
export const HeritaConceptDiagram = () => (
  <figure
    aria-label={DIAGRAM_COPY.figureLabel}
    className="mt-6 rounded-lg border border-border bg-card p-3 sm:p-5 print:break-inside-avoid"
  >
    {/* デスクトップ・印刷向け横向き図（md 以上 / print） */}
    <svg
      aria-hidden="true"
      viewBox="0 0 840 194"
      className="hidden h-auto w-full font-sans md:block print:block"
    >
      {/* 左：業務システム（手放せる側） */}
      <rect
        x="6"
        y="12"
        width="218"
        height="170"
        rx="10"
        fill="var(--surface-sunken)"
        stroke="var(--line-strong)"
        strokeWidth="1.25"
        strokeDasharray="6 4"
      />
      <rect
        x="97"
        y="53"
        width="36"
        height="28"
        rx="4"
        fill="var(--surface)"
        stroke="var(--ink-muted)"
        strokeWidth="1.5"
      />
      <line x1="97" y1="62" x2="133" y2="62" stroke="var(--ink-muted)" strokeWidth="1.25" />
      <line
        x1="104"
        y1="69"
        x2="126"
        y2="69"
        stroke="var(--line-strong)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <line
        x1="104"
        y1="75"
        x2="119"
        y2="75"
        stroke="var(--line-strong)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />

      <text x="115" y="113" textAnchor="middle" fill="var(--ink)" fontSize="16.5" fontWeight="600">
        {DIAGRAM_COPY.sourceTitle}
      </text>
      <text x="115" y="137" textAnchor="middle" fill="var(--ink-muted)" fontSize="13">
        {DIAGRAM_COPY.sourceSub}
      </text>

      {/* 矢印 1：取り出す */}
      <text x="259" y="83" textAnchor="middle" fill="var(--cobalt)" fontSize="13" fontWeight="600">
        {DIAGRAM_COPY.arrowExport}
      </text>
      <line x1="232" y1="97" x2="281" y2="97" stroke="var(--cobalt)" strokeWidth="2" />
      <polygon points="280,91 290,97 280,103" fill="var(--cobalt)" />

      {/* 中央：herita ファイル（手元に残すもの） */}
      <rect
        x="294"
        y="12"
        width="252"
        height="170"
        rx="10"
        fill="var(--surface)"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
      />
      <rect x="400" y="24" width="40" height="32" rx="6" fill="var(--accent-tint)" />
      <rect
        x="408"
        y="30"
        width="24"
        height="6"
        rx="1.5"
        fill="none"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
      />
      <path
        d="M410 36v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V36"
        fill="none"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <line
        x1="417"
        y1="41"
        x2="423"
        y2="41"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />

      <text x="420" y="80" textAnchor="middle" fill="var(--ink)" fontSize="16.5" fontWeight="600">
        {DIAGRAM_COPY.fileTitle}
      </text>

      {/* 中身3チップ */}
      <rect
        x="308"
        y="96"
        width="70"
        height="34"
        rx="6"
        fill="var(--surface-sunken)"
        stroke="var(--line)"
        strokeWidth="1"
      />
      <text x="343" y="118" textAnchor="middle" fill="var(--ink)" fontSize="13.5" fontWeight="600">
        {DIAGRAM_COPY.fileItems[0]}
      </text>

      <rect
        x="385"
        y="96"
        width="70"
        height="34"
        rx="6"
        fill="var(--surface-sunken)"
        stroke="var(--line)"
        strokeWidth="1"
      />
      <text x="420" y="118" textAnchor="middle" fill="var(--ink)" fontSize="13.5" fontWeight="600">
        {DIAGRAM_COPY.fileItems[1]}
      </text>

      <rect
        x="462"
        y="96"
        width="70"
        height="34"
        rx="6"
        fill="var(--surface-sunken)"
        stroke="var(--line)"
        strokeWidth="1"
      />
      <text x="497" y="118" textAnchor="middle" fill="var(--ink)" fontSize="13.5" fontWeight="600">
        {DIAGRAM_COPY.fileItems[2]}
      </text>

      <text x="420" y="158" textAnchor="middle" fill="var(--ink-muted)" fontSize="13">
        {DIAGRAM_COPY.storageNote}
      </text>

      {/* 矢印 2：開くだけ */}
      <text x="581" y="83" textAnchor="middle" fill="var(--cobalt)" fontSize="13" fontWeight="600">
        {DIAGRAM_COPY.arrowOpen}
      </text>
      <line x1="554" y1="97" x2="603" y2="97" stroke="var(--cobalt)" strokeWidth="2" />
      <polygon points="602,91 612,97 602,103" fill="var(--cobalt)" />

      {/* 右：いつでも検索・閲覧（この画面） */}
      <rect
        x="616"
        y="12"
        width="218"
        height="170"
        rx="10"
        fill="var(--accent-tint)"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
      />
      <rect x="762" y="22" width="60" height="22" rx="4" fill="var(--primary)" />
      <text
        x="792"
        y="37"
        textAnchor="middle"
        fill="var(--on-primary)"
        fontSize="11.5"
        fontWeight="600"
      >
        {DIAGRAM_COPY.viewerBadge}
      </text>

      <circle
        cx="722"
        cy="38"
        r="9"
        fill="var(--surface)"
        stroke="var(--cobalt)"
        strokeWidth="1.75"
      />
      <line
        x1="728.5"
        y1="44.5"
        x2="736"
        y2="52"
        stroke="var(--cobalt)"
        strokeWidth="2"
        strokeLinecap="round"
      />

      <text
        x="725"
        y="78"
        textAnchor="middle"
        fill="var(--info-ink)"
        fontSize="16.5"
        fontWeight="600"
      >
        {DIAGRAM_COPY.viewerTitle}
      </text>

      <rect
        x="628"
        y="94"
        width="194"
        height="74"
        rx="6"
        fill="var(--surface)"
        stroke="var(--line)"
        strokeWidth="1"
      />
      <path
        d="M640 113l3.5 3.5L651 109"
        fill="none"
        stroke="var(--success)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text x="658" y="118" fill="var(--ink)" fontSize="13" fontWeight="600">
        {DIAGRAM_COPY.viewerBenefit1}
      </text>

      <line x1="640" y1="131" x2="810" y2="131" stroke="var(--line)" strokeWidth="1" />

      <path
        d="M640 148l3.5 3.5L651 144"
        fill="none"
        stroke="var(--success)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text x="658" y="153" fill="var(--ink)" fontSize="13" fontWeight="600">
        {DIAGRAM_COPY.viewerBenefit2}
      </text>
    </svg>

    {/* モバイル向け縦向き図（md 未満・印刷時は非表示） */}
    <svg
      aria-hidden="true"
      viewBox="0 0 340 442"
      className="mx-auto block h-auto w-full max-w-[380px] font-sans md:hidden print:hidden"
    >
      {/* 上：業務システム */}
      <rect
        x="8"
        y="8"
        width="324"
        height="72"
        rx="10"
        fill="var(--surface-sunken)"
        stroke="var(--line-strong)"
        strokeWidth="1.25"
        strokeDasharray="6 4"
      />
      <rect
        x="26"
        y="31"
        width="34"
        height="26"
        rx="4"
        fill="var(--surface)"
        stroke="var(--ink-muted)"
        strokeWidth="1.5"
      />
      <line x1="26" y1="39" x2="60" y2="39" stroke="var(--ink-muted)" strokeWidth="1.25" />
      <line
        x1="32"
        y1="46"
        x2="53"
        y2="46"
        stroke="var(--line-strong)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <line
        x1="32"
        y1="52"
        x2="47"
        y2="52"
        stroke="var(--line-strong)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />

      <text x="72" y="42" fill="var(--ink)" fontSize="15.5" fontWeight="600">
        {DIAGRAM_COPY.sourceTitle}
      </text>
      <text x="72" y="61" fill="var(--ink-muted)" fontSize="12">
        {DIAGRAM_COPY.sourceSub}
      </text>

      {/* 矢印 1：取り出す */}
      <line x1="170" y1="84" x2="170" y2="112" stroke="var(--cobalt)" strokeWidth="2" />
      <polygon points="164,110 170,120 176,110" fill="var(--cobalt)" />
      <text x="184" y="104" fill="var(--cobalt)" fontSize="12" fontWeight="600">
        {DIAGRAM_COPY.arrowExport}
      </text>

      {/* 中央：herita ファイル */}
      <rect
        x="8"
        y="122"
        width="324"
        height="134"
        rx="10"
        fill="var(--surface)"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
      />
      <rect x="24" y="136" width="36" height="30" rx="6" fill="var(--accent-tint)" />
      <rect
        x="31"
        y="142"
        width="22"
        height="5.5"
        rx="1.5"
        fill="none"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
      />
      <path
        d="M33 147.5v10.5a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-10.5"
        fill="none"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <line
        x1="39"
        y1="152"
        x2="45"
        y2="152"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />

      <text x="72" y="157" fill="var(--ink)" fontSize="15.5" fontWeight="600">
        {DIAGRAM_COPY.fileTitle}
      </text>

      <rect
        x="24"
        y="178"
        width="92"
        height="32"
        rx="6"
        fill="var(--surface-sunken)"
        stroke="var(--line)"
        strokeWidth="1"
      />
      <text x="70" y="198" textAnchor="middle" fill="var(--ink)" fontSize="12.5" fontWeight="600">
        {DIAGRAM_COPY.fileItems[0]}
      </text>

      <rect
        x="124"
        y="178"
        width="92"
        height="32"
        rx="6"
        fill="var(--surface-sunken)"
        stroke="var(--line)"
        strokeWidth="1"
      />
      <text x="170" y="198" textAnchor="middle" fill="var(--ink)" fontSize="12.5" fontWeight="600">
        {DIAGRAM_COPY.fileItems[1]}
      </text>

      <rect
        x="224"
        y="178"
        width="92"
        height="32"
        rx="6"
        fill="var(--surface-sunken)"
        stroke="var(--line)"
        strokeWidth="1"
      />
      <text x="270" y="198" textAnchor="middle" fill="var(--ink)" fontSize="12.5" fontWeight="600">
        {DIAGRAM_COPY.fileItems[2]}
      </text>

      <text x="170" y="236" textAnchor="middle" fill="var(--ink-muted)" fontSize="12.5">
        {DIAGRAM_COPY.storageNote}
      </text>

      {/* 矢印 2：開くだけ */}
      <line x1="170" y1="260" x2="170" y2="288" stroke="var(--cobalt)" strokeWidth="2" />
      <polygon points="164,286 170,296 176,286" fill="var(--cobalt)" />
      <text x="184" y="280" fill="var(--cobalt)" fontSize="12" fontWeight="600">
        {DIAGRAM_COPY.arrowOpen}
      </text>

      {/* 下：いつでも検索・閲覧 */}
      <rect
        x="8"
        y="298"
        width="324"
        height="136"
        rx="10"
        fill="var(--accent-tint)"
        stroke="var(--cobalt)"
        strokeWidth="1.5"
      />
      <circle
        cx="39"
        cy="326"
        r="8.5"
        fill="var(--surface)"
        stroke="var(--cobalt)"
        strokeWidth="1.75"
      />
      <line
        x1="45"
        y1="332"
        x2="51.5"
        y2="338.5"
        stroke="var(--cobalt)"
        strokeWidth="2"
        strokeLinecap="round"
      />

      <text x="64" y="333" fill="var(--info-ink)" fontSize="15.5" fontWeight="600">
        {DIAGRAM_COPY.viewerTitle}
      </text>
      <rect x="252" y="316" width="64" height="22" rx="4" fill="var(--primary)" />
      <text
        x="284"
        y="331"
        textAnchor="middle"
        fill="var(--on-primary)"
        fontSize="11"
        fontWeight="600"
      >
        {DIAGRAM_COPY.viewerBadge}
      </text>

      <rect
        x="24"
        y="352"
        width="292"
        height="68"
        rx="6"
        fill="var(--surface)"
        stroke="var(--line)"
        strokeWidth="1"
      />
      <path
        d="M38 371l3.5 3.5L49 367"
        fill="none"
        stroke="var(--success)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text x="58" y="376" fill="var(--ink)" fontSize="12.5" fontWeight="600">
        {DIAGRAM_COPY.viewerBenefit1}
      </text>

      <line x1="38" y1="386" x2="302" y2="386" stroke="var(--line)" strokeWidth="1" />

      <path
        d="M38 402l3.5 3.5L49 398"
        fill="none"
        stroke="var(--success)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text x="58" y="407" fill="var(--ink)" fontSize="12.5" fontWeight="600">
        {DIAGRAM_COPY.viewerBenefit2}
      </text>
    </svg>

    <figcaption className="sr-only">
      業務システム（kintone など）からデータ・添付・つながりを herita
      ファイルとして取り出し、PCや社内ストレージにそのまま保管できます。あとはこの画面で開くだけで、元の契約がなくても、データを外部に送信せずいつでも検索・閲覧できます。
    </figcaption>
  </figure>
);
