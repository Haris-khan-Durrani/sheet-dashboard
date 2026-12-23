import { NextResponse } from 'next/server';
import { getSettings, updateSettings } from '../../../lib/sheets-engine';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const settings = await getSettings();
    return NextResponse.json(settings, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const adminKey = request.headers.get('x-admin-key') || body.adminPass;
    if (!process.env.ADMIN_PASSWORD || adminKey !== process.env.ADMIN_PASSWORD) {
      return NextResponse.json({ error: 'Unauthorized: Invalid executive credentials.' }, { status: 401 });
    }
    const updated = await updateSettings(body);
    return NextResponse.json({ ok: true, settings: updated }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
