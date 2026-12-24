function schedule(name: string, interval: number, task: () => Promise<void>) {
  async function run() {
    try {
      await task();
    } catch (error) {
      console.error(name + ' failed', error);
    } finally {
      setTimeout(run, interval).unref();
    }
  }
  void run();
}

export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.VOLO_INSTANT_EXPIRY === '1') {
    const { supabaseAdmin } = await import('@/lib/supabase-server');
    schedule('Instant assignment expiry', 60000, async () => {
      const { error } = await supabaseAdmin.rpc('expire_instant_assignments');
      if (error) throw error;
    });
  }
  if (process.env.VOLO_PHOTO_CLEANUP === '1') {
    const { purgeWorkPhotos } = await import('./app/api/_shared/photo-retention');
    schedule('Work photo cleanup', 3600000, purgeWorkPhotos);
  }
}
