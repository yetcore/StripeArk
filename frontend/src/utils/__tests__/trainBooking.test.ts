import { describe, expect, it } from 'vitest';
import { buildTrainBookingLinks } from '../trainBooking';

describe('buildTrainBookingLinks 火车票订票入口', () => {
  it('按站名与日期生成 12306 / 携程 / 去哪儿三个查询链接', () => {
    const links = buildTrainBookingLinks({
      fromStation: '西安北',
      toStation: '上海虹桥',
      date: '2026-12-25',
    });

    expect(links.map((l) => l.provider)).toEqual(['rail12306', 'ctrip', 'qunar']);
    expect(links[0].url).toBe(
      `https://kyfw.12306.cn/otn/leftTicket/init?linktypeid=dc&fs=${encodeURIComponent('西安北')}&ts=${encodeURIComponent('上海虹桥')}&date=2026-12-25&flag=N,N,Y`
    );
    expect(links[1].url).toContain(`from=${encodeURIComponent('西安北')}`);
    expect(links[1].url).toContain(`to=${encodeURIComponent('上海虹桥')}`);
    expect(links[1].url).toContain('day=2026-12-25');
    expect(links[2].url).toContain('date=2026-12-25');
  });

  it('日期非法或缺失时不把日期拼进链接', () => {
    const links = buildTrainBookingLinks({
      fromStation: '北京南',
      toStation: '杭州东',
      date: '下周三',
    });

    expect(links).toHaveLength(3);
    expect(links[0].url).not.toContain('date=');
    expect(links[1].url).not.toContain('day=');
    expect(links[2].url).not.toContain('date=');
  });

  it('站名缺失时返回空数组，避免跳转无效页面', () => {
    expect(buildTrainBookingLinks({ fromStation: '', toStation: '杭州东' })).toEqual([]);
    expect(buildTrainBookingLinks({ fromStation: '北京南', toStation: '  ' })).toEqual([]);
  });
});
