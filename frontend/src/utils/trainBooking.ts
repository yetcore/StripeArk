export interface TrainBookingLink {
  provider: 'rail12306' | 'ctrip' | 'qunar';
  label: string;
  url: string;
}

function normalizeDate(date?: string): string | undefined {
  const trimmed = (date || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : undefined;
}

/**
 * 生成火车票外部订票入口：只用已知的出发/到达站名与日期拼查询页，不构造车次或价格。
 * 站名缺失时返回空数组，避免跳到无效页面。
 */
export function buildTrainBookingLinks(params: {
  fromStation: string;
  toStation: string;
  date?: string;
}): TrainBookingLink[] {
  const from = params.fromStation.trim();
  const to = params.toStation.trim();
  if (!from || !to) return [];

  const date = normalizeDate(params.date);
  const f = encodeURIComponent(from);
  const t = encodeURIComponent(to);

  return [
    {
      provider: 'rail12306',
      label: '12306 订票',
      url: `https://kyfw.12306.cn/otn/leftTicket/init?linktypeid=dc&fs=${f}&ts=${t}${
        date ? `&date=${date}` : ''
      }&flag=N,N,Y`,
    },
    {
      provider: 'ctrip',
      label: '携程火车票',
      url: `https://trains.ctrip.com/TrainBooking/Search.aspx?from=${f}&to=${t}${
        date ? `&day=${date}` : ''
      }`,
    },
    {
      provider: 'qunar',
      label: '去哪儿火车票',
      url: `https://train.qunar.com/stationToStation.htm?fromStation=${f}&toStation=${t}${
        date ? `&date=${date}` : ''
      }`,
    },
  ];
}
