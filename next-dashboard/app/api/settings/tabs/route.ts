import { NextResponse } from 'next/server';
import { fetchSpreadsheetTabs } from '../../../../lib/sheets-engine';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const result = await fetchSpreadsheetTabs(body.spreadsheetId);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
