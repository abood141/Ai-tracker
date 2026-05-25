// ============================================================
// Space Link - WhatsApp AI Agent للصيانة الميدانية
// ============================================================
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const Anthropic = require('@anthropic-ai/sdk');
const { createClient } = require('@supabase/supabase-js');
const schedule = require('node-schedule');
const fs = require('fs');
const path = require('path');

// ─── الإعدادات ───────────────────────────────────────────────
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://icpqrnzvxjexdzwfkcjm.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const ANTHROPIC_KEY = process.env.ANTHROPIC_KEY;
const ADMIN_NUMBERS = (process.env.ADMIN_NUMBERS || '').split(','); // أرقام المديرين

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const anthropic = new Anthropic({ apiKey: ANTHROPIC_KEY });

// ─── حالات الصيانة ───────────────────────────────────────────
const STATUS = {
  ASSIGNED: 'assigned',       // صيانة مسندة للفني
  LIKED: 'liked',             // الفني لايك = وصل
  FEEDBACK: 'feedback',       // أرسل فيدباك
  COMPLETED: 'completed',     // مكتملة مع صور وموقع
  DELAYED: 'delayed',         // متأخرة
  BLOCKED: 'blocked',         // مبلغ عن عائق
};

// ذاكرة مؤقتة للتذكيرات النشطة
const activeTimers = new Map();

// ─── WhatsApp Client ─────────────────────────────────────────
const client = new Client({
  authStrategy: new LocalAuth({ clientId: 'space-link-agent' }),
  puppeteer: {
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  }
});

client.on('qr', qr => {
  console.log('\n📱 امسح الكود للدخول على WhatsApp:\n');
  qrcode.generate(qr, { small: true });
});

client.on('ready', () => {
  console.log('✅ WhatsApp Agent جاهز!');
  startDailyReport();
});

// ─── استقبال الرسائل ─────────────────────────────────────────
client.on('message', async msg => {
  const from = msg.from; // رقم المرسل
  const body = msg.body?.trim();
  
  // تجاهل رسائل البوت نفسه
  if (msg.fromMe) return;

  // تحديد إذا الشخص فني
  const tech = await getTechnicianByPhone(from);
  const isAdmin = ADMIN_NUMBERS.includes(from.replace('@c.us', ''));

  if (isAdmin) {
    await handleAdminMessage(msg, body);
    return;
  }

  if (tech) {
    await handleTechMessage(msg, body, tech);
  }
});

// ─── معالجة رسائل الفني ──────────────────────────────────────
async function handleTechMessage(msg, body, tech) {
  const from = msg.from;
  const lowerBody = body?.toLowerCase() || '';
  
  // كشف اللايك / وصلت
  if (isArrivalMessage(lowerBody)) {
    await handleArrival(msg, tech);
    return;
  }

  // كشف الفيدباك (عائق)
  if (isFeedbackMessage(lowerBody)) {
    await handleFeedback(msg, tech, body);
    return;
  }

  // استقبال صور + موقع للإكمال
  if (msg.hasMedia || msg.location) {
    await handleMediaOrLocation(msg, tech);
    return;
  }

  // أي رسالة نصية أخرى → AI يجاوب
  await handleAIResponse(msg, tech, body);
}

// ─── وصول الفني (لايك) ───────────────────────────────────────
async function handleArrival(msg, tech) {
  const from = msg.from;
  
  // جلب الصيانة المفتوحة للفني
  const { data: ticket } = await supabase
    .from('maintenance_tickets')
    .select('*')
    .eq('tech_id', tech.id)
    .eq('status', STATUS.ASSIGNED)
    .order('created_at', { ascending: true })
    .limit(1)
    .single();

  if (!ticket) {
    await msg.reply('⚠️ ما عندك صيانة مفتوحة حالياً.');
    return;
  }

  const now = new Date();
  const assignedAt = new Date(ticket.assigned_at);
  const minutesSinceAssigned = (now - assignedAt) / 60000;

  // تحديث الحالة
  await supabase.from('maintenance_tickets').update({
    status: STATUS.LIKED,
    arrived_at: now.toISOString(),
    arrival_delay_minutes: Math.round(minutesSinceAssigned),
  }).eq('id', ticket.id);

  // تقييم الوصول
  let evaluation = '';
  if (minutesSinceAssigned <= 10) {
    evaluation = `✅ ممتاز! وصلت خلال ${Math.round(minutesSinceAssigned)} دقيقة.`;
  } else {
    evaluation = `⚠️ وصلت متأخر ${Math.round(minutesSinceAssigned)} دقيقة (الحد 10 دقائق).`;
  }

  await msg.reply(
    `📍 *تم تسجيل وصولك*\n${evaluation}\n\n` +
    `⏱️ عندك *5 دقائق* لإرسال فيدباك عن حالة الصيانة.\n` +
    `📝 أكتب: **"فيدباك: [وصف الحالة]"**\n` +
    `مثال: فيدباك: المشترك متواجد، بدأنا الشغل`
  );

  // مؤقت 5 دقائق للفيدباك
  clearTimerForTicket(ticket.id);
  const feedbackTimer = setTimeout(async () => {
    // تحقق إذا الفيدباك وصل
    const { data: updated } = await supabase
      .from('maintenance_tickets')
      .select('status')
      .eq('id', ticket.id)
      .single();
    
    if (updated?.status === STATUS.LIKED) {
      // لم يرسل فيدباك
      await client.sendMessage(from,
        `🔔 *تذكير:* مرت 5 دقائق ولم ترسل فيدباك!\n` +
        `أكتب: **فيدباك: [وصف الوضع]**`
      );
      
      // إشعار المدير
      await notifyAdmins(
        `⚠️ *تنبيه:* الفني *${tech.name}* لم يرسل فيدباك بعد 5 دقائق من الوصول.\n` +
        `الصيانة: ${ticket.subscriber_name || ticket.id}`
      );
    }
  }, 5 * 60 * 1000); // 5 دقائق

  activeTimers.set(`feedback_${ticket.id}`, feedbackTimer);
}

// ─── فيدباك الفني ────────────────────────────────────────────
async function handleFeedback(msg, tech, body) {
  const feedbackText = body.replace(/^فيدباك[:\s]*/i, '').trim();
  
  const { data: ticket } = await supabase
    .from('maintenance_tickets')
    .select('*')
    .eq('tech_id', tech.id)
    .in('status', [STATUS.LIKED, STATUS.ASSIGNED])
    .order('created_at', { ascending: true })
    .limit(1)
    .single();

  if (!ticket) {
    await msg.reply('⚠️ ما عندك صيانة مفتوحة.');
    return;
  }

  // AI يحلل الفيدباك
  const aiAnalysis = await analyzeWithAI(feedbackText, ticket);
  
  await supabase.from('maintenance_tickets').update({
    status: aiAnalysis.isBlocked ? STATUS.BLOCKED : STATUS.FEEDBACK,
    feedback_text: feedbackText,
    feedback_at: new Date().toISOString(),
    ai_analysis: aiAnalysis.summary,
    is_blocked: aiAnalysis.isBlocked,
  }).eq('id', ticket.id);

  clearTimerForTicket(`feedback_${ticket.id}`);

  if (aiAnalysis.isBlocked) {
    await msg.reply(
      `📋 *فيدباك مسجل* - عائق مكتشف\n` +
      `🤖 AI: ${aiAnalysis.summary}\n\n` +
      `تم إشعار المدير. تابع بعد حل المشكلة.`
    );
    await notifyAdmins(
      `🚧 *عائق ميداني*\nالفني: ${tech.name}\n` +
      `الصيانة: ${ticket.subscriber_name || ticket.id}\n` +
      `الفيدباك: ${feedbackText}\n` +
      `تقييم AI: ${aiAnalysis.summary}`
    );
  } else {
    await msg.reply(
      `✅ *فيدباك مسجل*\n${aiAnalysis.summary}\n\n` +
      `📸 بعد إنهاء الصيانة أرسل:\n` +
      `1️⃣ صورة الكابينة\n2️⃣ صورة بور ONU\n3️⃣ صورة Speed Test\n4️⃣ موقعك (Location)`
    );
  }
}

// ─── استقبال الصور والموقع ───────────────────────────────────
async function handleMediaOrLocation(msg, tech) {
  const { data: ticket } = await supabase
    .from('maintenance_tickets')
    .select('*')
    .eq('tech_id', tech.id)
    .in('status', [STATUS.FEEDBACK, STATUS.LIKED, STATUS.ASSIGNED])
    .order('created_at', { ascending: true })
    .limit(1)
    .single();

  if (!ticket) return;

  // جلب أو إنشاء سجل إكمال
  const { data: completion } = await supabase
    .from('ticket_completions')
    .select('*')
    .eq('ticket_id', ticket.id)
    .single();

  const updateData = {};

  if (msg.location) {
    updateData.location_lat = msg.location.latitude;
    updateData.location_lng = msg.location.longitude;
    updateData.location_sent_at = new Date().toISOString();
  }

  if (msg.hasMedia) {
    const media = await msg.downloadMedia();
    const photoCount = (completion?.photos_count || 0) + 1;
    
    // حفظ الصورة
    const filename = `ticket_${ticket.id}_photo_${photoCount}_${Date.now()}.jpg`;
    fs.writeFileSync(path.join('./media', filename), media.data, 'base64');
    
    updateData.photos_count = photoCount;
    updateData[`photo_${photoCount}_path`] = filename;
  }

  // upsert
  if (completion) {
    await supabase.from('ticket_completions').update(updateData).eq('ticket_id', ticket.id);
  } else {
    await supabase.from('ticket_completions').insert({ ticket_id: ticket.id, ...updateData });
  }

  // جلب الحالة المحدثة
  const { data: updatedCompletion } = await supabase
    .from('ticket_completions')
    .select('*')
    .eq('ticket_id', ticket.id)
    .single();

  const photosCount = updatedCompletion?.photos_count || 0;
  const hasLocation = !!updatedCompletion?.location_lat;

  const missing = [];
  if (photosCount < 3) missing.push(`${3 - photosCount} صورة متبقية`);
  if (!hasLocation) missing.push('الموقع');

  if (missing.length === 0) {
    // اكتملت جميع المتطلبات
    const now = new Date();
    const completionTime = ticket.arrived_at
      ? Math.round((now - new Date(ticket.arrived_at)) / 60000)
      : null;

    await supabase.from('maintenance_tickets').update({
      status: STATUS.COMPLETED,
      completed_at: now.toISOString(),
      completion_duration_minutes: completionTime,
    }).eq('id', ticket.id);

    // تقييم وقت الإنجاز
    let rating = '⭐⭐⭐⭐⭐';
    if (completionTime > 60) rating = '⭐⭐⭐';
    if (completionTime > 120) rating = '⭐⭐';

    await msg.reply(
      `🎉 *صيانة مكتملة!*\n` +
      `⏱️ وقت الإنجاز: ${completionTime} دقيقة\n` +
      `${rating}\n\n` +
      `تم حفظ جميع البيانات ✅`
    );

    await notifyAdmins(
      `✅ *صيانة مكتملة*\nالفني: ${tech.name}\n` +
      `المشترك: ${ticket.subscriber_name || ticket.id}\n` +
      `وقت الإنجاز: ${completionTime} دقيقة ${rating}`
    );
  } else {
    await msg.reply(
      `✅ تم استلام ${msg.hasMedia ? 'الصورة' : 'الموقع'}\n` +
      `📋 المتبقي: ${missing.join(' + ')}\n\n` +
      `الصور المطلوبة: كابينة + بور ONU + Speed Test + موقع`
    );
  }
}

// ─── AI تحليل الفيدباك ───────────────────────────────────────
async function analyzeWithAI(feedbackText, ticket) {
  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 300,
      messages: [{
        role: 'user',
        content: `أنت مساعد لشركة إنترنت في العراق. حلل هذا الفيدباك من فني صيانة:

"${feedbackText}"

أجب بـ JSON فقط:
{
  "isBlocked": true/false (هل فيه عائق يمنع الفني من إكمال الصيانة؟),
  "summary": "ملخص قصير بالعربي",
  "reason": "سبب التأخير إن وجد"
}

العوائق الشائعة: مشترك غائب، بيت مغلق، مشكلة في المعدات، طقس سيء`
      }]
    });

    const text = response.content[0].text.replace(/```json|```/g, '').trim();
    return JSON.parse(text);
  } catch {
    return { isBlocked: false, summary: feedbackText, reason: '' };
  }
}

// ─── رد AI على الرسائل العامة ────────────────────────────────
async function handleAIResponse(msg, tech, body) {
  const { data: recentTickets } = await supabase
    .from('maintenance_tickets')
    .select('*')
    .eq('tech_id', tech.id)
    .gte('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
    .order('created_at', { ascending: false })
    .limit(3);

  const context = recentTickets?.map(t => 
    `صيانة ${t.id}: ${t.subscriber_name}, الحالة: ${t.status}`
  ).join('\n') || 'لا توجد صيانات';

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-20250514',
    max_tokens: 200,
    messages: [{
      role: 'user',
      content: `أنت AI مساعد لشركة إنترنت. الفني: ${tech.name}
صيانات اليوم:
${context}

رسالة الفني: "${body}"

أجب بشكل مختصر ومفيد باللغة العربية.`
    }]
  });

  await msg.reply(response.content[0].text);
}

// ─── تقرير نهاية اليوم ───────────────────────────────────────
async function generateDailyReport() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const { data: tickets } = await supabase
    .from('maintenance_tickets')
    .select(`
      *,
      technicians (name, phone),
      ticket_completions (photos_count, location_lat)
    `)
    .gte('created_at', today.toISOString());

  if (!tickets?.length) return 'لا توجد صيانات اليوم.';

  // تجميع بالفني
  const techStats = {};
  tickets.forEach(t => {
    const techName = t.technicians?.name || 'غير محدد';
    if (!techStats[techName]) {
      techStats[techName] = {
        total: 0, completed: 0, delayed: 0, blocked: 0,
        avgCompletionTime: [], materials: {}
      };
    }
    techStats[techName].total++;
    if (t.status === STATUS.COMPLETED) techStats[techName].completed++;
    if (t.status === STATUS.DELAYED) techStats[techName].delayed++;
    if (t.is_blocked) techStats[techName].blocked++;
    if (t.completion_duration_minutes) {
      techStats[techName].avgCompletionTime.push(t.completion_duration_minutes);
    }
    // المواد
    if (t.materials_used) {
      Object.entries(t.materials_used).forEach(([mat, qty]) => {
        techStats[techName].materials[mat] = (techStats[techName].materials[mat] || 0) + qty;
      });
    }
  });

  // بناء التقرير
  let report = `📊 *تقرير نهاية اليوم - ${today.toLocaleDateString('ar-IQ')}*\n`;
  report += `${'─'.repeat(30)}\n`;
  report += `📋 إجمالي الصيانات: ${tickets.length}\n\n`;

  Object.entries(techStats).forEach(([name, stats]) => {
    const avgTime = stats.avgCompletionTime.length
      ? Math.round(stats.avgCompletionTime.reduce((a, b) => a + b, 0) / stats.avgCompletionTime.length)
      : 'N/A';
    
    // تقييم
    const rate = stats.total > 0 ? (stats.completed / stats.total) * 100 : 0;
    let rating = rate >= 90 ? '⭐⭐⭐⭐⭐' : rate >= 70 ? '⭐⭐⭐⭐' : rate >= 50 ? '⭐⭐⭐' : '⭐⭐';

    report += `👤 *${name}*\n`;
    report += `  ✅ مكتملة: ${stats.completed}/${stats.total}\n`;
    if (stats.blocked) report += `  🚧 عوائق: ${stats.blocked}\n`;
    report += `  ⏱️ متوسط الوقت: ${avgTime} دقيقة\n`;
    report += `  ${rating}\n`;
    
    if (Object.keys(stats.materials).length) {
      report += `  🔧 المواد:\n`;
      Object.entries(stats.materials).forEach(([mat, qty]) => {
        report += `    • ${mat}: ${qty}\n`;
      });
    }
    report += '\n';
  });

  return report;
}

async function startDailyReport() {
  // إرسال التقرير كل يوم الساعة 10 مساءً (بتوقيت بغداد)
  schedule.scheduleJob('0 19 * * *', async () => { // UTC = بغداد - 3
    const report = await generateDailyReport();
    await notifyAdmins(report);
    console.log('📊 تم إرسال التقرير اليومي');
  });
}

// ─── المراقبة التلقائية - صيانات بدون لايك ─────────────────
setInterval(async () => {
  const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  
  const { data: overdueTickets } = await supabase
    .from('maintenance_tickets')
    .select('*, technicians (name, phone)')
    .eq('status', STATUS.ASSIGNED)
    .lt('assigned_at', tenMinutesAgo);

  if (!overdueTickets?.length) return;

  for (const ticket of overdueTickets) {
    const techPhone = ticket.technicians?.phone + '@c.us';
    
    await client.sendMessage(techPhone,
      `🔔 *تذكير:* الصيانة ${ticket.subscriber_name} مسندة منذ أكثر من 10 دقائق!\n` +
      `إذا وصلت اكتب: **وصلت** أو **لايك**`
    );

    await supabase.from('maintenance_tickets')
      .update({ status: STATUS.DELAYED, last_reminder_at: new Date().toISOString() })
      .eq('id', ticket.id);

    await notifyAdmins(
      `⚠️ *تحذير:* الفني *${ticket.technicians?.name}* لم يؤكد الوصول!\n` +
      `الصيانة: ${ticket.subscriber_name}\n` +
      `منذ: 10+ دقائق`
    );
  }
}, 2 * 60 * 1000); // كل دقيقتين

// ─── معالجة رسائل الأدمن ─────────────────────────────────────
async function handleAdminMessage(msg, body) {
  if (body === '/تقرير' || body === '/report') {
    const report = await generateDailyReport();
    await msg.reply(report);
    return;
  }

  if (body?.startsWith('/صيانة ') || body?.startsWith('/assign ')) {
    // تعيين صيانة: /صيانة [رقم الفني] [اسم المشترك]
    await msg.reply('✅ لتعيين صيانة استخدم لوحة التحكم على الويب أو:\n/صيانة [رقم_الفني] [اسم_المشترك] [ملاحظات]');
    return;
  }

  await msg.reply(
    `🤖 *لوحة أوامر المدير*\n\n` +
    `/تقرير - تقرير اليوم\n` +
    `/فنيين - قائمة الفنيين\n` +
    `/صيانات - الصيانات المفتوحة`
  );
}

// ─── دوال مساعدة ─────────────────────────────────────────────
async function getTechnicianByPhone(whatsappId) {
  const phone = whatsappId.replace('@c.us', '');
  const { data } = await supabase
    .from('technicians')
    .select('*')
    .eq('phone', phone)
    .single();
  return data;
}

function isArrivalMessage(text) {
  const keywords = ['وصلت', 'لايك', 'وصل', 'arrived', 'وصلنا', 'حاضر', 'موجود'];
  return keywords.some(k => text.includes(k));
}

function isFeedbackMessage(text) {
  return text.startsWith('فيدباك') || text.startsWith('feedback') || text.startsWith('تقرير:');
}

function clearTimerForTicket(key) {
  if (activeTimers.has(key)) {
    clearTimeout(activeTimers.get(key));
    activeTimers.delete(key);
  }
}

async function notifyAdmins(message) {
  for (const number of ADMIN_NUMBERS) {
    if (number) {
      await client.sendMessage(`${number}@c.us`, message).catch(() => {});
    }
  }
}

// تأكد من وجود مجلد الميديا
if (!fs.existsSync('./media')) fs.mkdirSync('./media');

// ─── تشغيل البوت ─────────────────────────────────────────────
client.initialize();

module.exports = { client, generateDailyReport };
