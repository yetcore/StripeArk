// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlightSearchData, TripPlan } from '@/types/protocol';
import { FlightSearchPanel } from '../FlightSearchPanel';
import { searchFlights } from '@/services/api';

vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  return {
    ...actual,
    searchFlights: vi.fn(),
  };
});

const NOTICE =
  '航班时刻与票价需在以下平台实时查询，本页不提供票价与余票，也不生成航班号。';

const FLIGHT_RESULT: FlightSearchData = {
  origin_city: '北京市',
  destination_city: '上海市',
  date: '2026-12-26',
  origin_airport: {
    name: '北京首都国际机场',
    city: '北京市',
    location: { lng: 116.592918, lat: 40.079912 },
  },
  destination_airport: {
    name: '上海虹桥国际机场',
    city: '上海市',
    location: { lng: 121.336319, lat: 31.199173 },
  },
  distance_km: 1067,
  query_links: [
    {
      provider: 'ctrip',
      label: '携程机票',
      url: 'https://flights.ctrip.com/itinerary/oneway/%E5%8C%97%E4%BA%AC%E5%B8%82-%E4%B8%8A%E6%B5%B7%E5%B8%82?date=2026-12-26',
    },
    {
      provider: 'qunar',
      label: '去哪儿机票',
      url: 'https://flight.qunar.com/site/oneway_list.htm?searchDepartureAirport=%E5%8C%97%E4%BA%AC%E5%B8%82&searchArrivalAirport=%E4%B8%8A%E6%B5%B7%E5%B8%82&searchDepartureTime=2026-12-26',
    },
    {
      provider: 'google',
      label: 'Google Flights',
      url: 'https://www.google.com/travel/flights?q=Flights%20from%20%E5%8C%97%E4%BA%AC%E5%B8%82%20to%20%E4%B8%8A%E6%B5%B7%E5%B8%82',
    },
  ],
  notice: NOTICE,
};

function makePlan(): TripPlan {
  return {
    plan_id: 'plan-flight-test',
    city: '上海',
    origin_city: '北京',
    start_date: '2026-12-26',
    end_date: '2026-12-28',
    travel_days: 3,
    days: [],
    weather_info: [],
    overall_suggestions: '',
    budget: {
      total: 0,
      total_attractions: 0,
      total_hotels: 0,
      total_meals: 0,
      total_transportation: 0,
    },
    updated_at: '2026-12-24T00:00:00.000Z',
  } as TripPlan;
}

describe('FlightSearchPanel 跨城航班外部查询面板', () => {
  beforeEach(() => {
    vi.mocked(searchFlights).mockResolvedValue(FLIGHT_RESULT);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('渲染机场信息、三个外部查询外链与 notice，且不出现任何票价符号', async () => {
    await act(async () => {
      render(React.createElement(FlightSearchPanel, { plan: makePlan() }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId('flight-query-links')).not.toBeNull();
    });

    expect(screen.getByTestId('flight-search-panel')).not.toBeNull();
    expect(screen.getByText('北京首都国际机场')).not.toBeNull();
    expect(screen.getByText('上海虹桥国际机场')).not.toBeNull();
    expect(screen.getByText('约 1067 km')).not.toBeNull();

    const linksBox = screen.getByTestId('flight-query-links');
    const anchors = Array.from(linksBox.querySelectorAll('a'));
    expect(anchors).toHaveLength(3);
    expect(anchors.map((a) => a.textContent ?? '')).toEqual([
      expect.stringContaining('携程机票'),
      expect.stringContaining('去哪儿机票'),
      expect.stringContaining('Google Flights'),
    ]);
    for (const [idx, link] of FLIGHT_RESULT.query_links.entries()) {
      expect(anchors[idx].getAttribute('href')).toBe(link.url);
      expect(anchors[idx].getAttribute('target')).toBe('_blank');
      expect(anchors[idx].getAttribute('rel')).toContain('noopener');
    }

    expect(screen.getByTestId('flight-notice').textContent).toBe(NOTICE);
    expect(document.body.textContent).toContain(
      '本页不显示票价与航班号，点击平台实时查询'
    );
    // 面板不得出现任何票价金额
    expect(document.body.textContent ?? '').not.toContain('¥');
  });

  it('StrictMode 双挂载下自动查询被 abort 后仍会重新发起，不会永久转圈', async () => {
    const mocked = vi.mocked(searchFlights);
    mocked.mockImplementation(
      (_query, signal) =>
        new Promise<FlightSearchData>((resolve, reject) => {
          const timer = setTimeout(() => resolve(FLIGHT_RESULT), 5);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          });
        })
    );

    render(
      React.createElement(
        React.StrictMode,
        null,
        React.createElement(FlightSearchPanel, { plan: makePlan() })
      )
    );

    await waitFor(
      () => {
        expect(screen.getByText('北京首都国际机场')).not.toBeNull();
      },
      { timeout: 2000 }
    );
    expect(screen.queryByText(/正在解析/)).toBeNull();
  });
});
