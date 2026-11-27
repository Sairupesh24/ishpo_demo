import 'dotenv/config';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import {
  dbReady,
  default as pool,
  seedAllOrganizationServices,
  autoAllocateStaffServices,
} from './db.js';

const DEMO_PASSWORD = 'password123';
const DEMO_ORG_SLUG = 'apex-demo';
const DEMO_ORG_CODE = '778899';
const DEMO_UHID_PREFIX = 'APX';

async function runDemoSeed() {
  await dbReady;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Check if demo org already exists
    let orgRes = await client.query(
      `SELECT id, name, org_code FROM organizations WHERE slug = $1 OR org_code = $2 LIMIT 1`,
      [DEMO_ORG_SLUG, DEMO_ORG_CODE]
    );

    let orgId;
    if (orgRes.rows.length > 0) {
      console.log('Demo organization already exists:', orgRes.rows[0]);
      orgId = orgRes.rows[0].id;
      await client.query('COMMIT');
      return;
    }

    const enabledModules = JSON.stringify([
      'admin',
      'crm',
      'settings',
      'clinical',
      'sports_scientist',
      'ams',
      'nutritionist',
      'hr',
      'foe',
      'questionnaires',
      'planner',
      'analytics',
      'client',
      'teamcomms',
      'knowledge_base',
    ]);

    const insertOrgRes = await client.query(
      `INSERT INTO organizations (
        name, official_name, slug, org_code, uhid_prefix, status, subscription_plan,
        contact_email, contact_phone, official_address, enabled_modules,
        allow_custom_duration, default_slot_duration, default_slot_capacity
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      RETURNING id`,
      [
        'Apex Sports Health Demo',
        'Apex Sports Health & Performance Hub (Demo)',
        DEMO_ORG_SLUG,
        DEMO_ORG_CODE,
        DEMO_UHID_PREFIX,
        'active',
        'pro',
        'admin@apexdemo.com',
        '+91 98000 11223',
        '100 Demo Performance Way, Indiranagar, Bengaluru 560038',
        enabledModules,
        true,
        60,
        2,
      ]
    );
    orgId = insertOrgRes.rows[0].id;

    // Organization notification settings
    await client.query(
      `INSERT INTO organization_notification_settings (organization_id)
       VALUES ($1) ON CONFLICT (organization_id) DO NOTHING`,
      [orgId]
    );

    // Seed all default services for this organization
    await seedAllOrganizationServices(client);

    // Ensure basic services exist with non-zero base_price for billing demos
    const servicePriceMap = {
      'Physiotherapy': 1500,
      'Consultation': 1800,
      'Performance Assessment': 3500,
      'Training': 1200,
      'Device Assessment': 2500,
    };
    for (const [svcName, price] of Object.entries(servicePriceMap)) {
      await client.query(
        `UPDATE services SET base_price = $1 WHERE organization_id = $2 AND name = $3`,
        [price, orgId, svcName]
      );
    }

    const servicesRes = await client.query(
      `SELECT id, name FROM services WHERE organization_id = $1`,
      [orgId]
    );
    const serviceByName = new Map(servicesRes.rows.map((r) => [r.name, r.id]));

    // Create Organization Locations
    const loc1Res = await client.query(
      `INSERT INTO locations (organization_id, name, address)
       VALUES ($1, 'Main Performance Arena', 'Ground Floor, Apex Demo Center') RETURNING id`,
      [orgId]
    );
    const loc2Res = await client.query(
      `INSERT INTO locations (organization_id, name, address)
       VALUES ($1, 'Rehab & Recovery Wing', 'First Floor, Apex Demo Center') RETURNING id`,
      [orgId]
    );
    const mainLocId = loc1Res.rows[0].id;

    // Referral sources & Client orgs
    await client.query(
      `INSERT INTO referralsources (organization_id, name) VALUES ($1, 'Coach Referral'), ($1, 'Website Enquiry'), ($1, 'Walk-in')
       ON CONFLICT DO NOTHING`,
      [orgId]
    );
    await client.query(
      `INSERT INTO clientorganizations (organization_id, name) VALUES ($1, 'Apex Athletics Academy'), ($1, 'Metro Badminton Club')
       ON CONFLICT DO NOTHING`,
      [orgId]
    );

    const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);

    // Create Org Admin + Dummy Staff
    const staffDefs = [
      {
        email: 'admin@apexdemo.com',
        role: 'admin',
        firstName: 'Alex',
        lastName: 'Morgan',
        profession: 'admin',
        amsRole: null,
        mobile: '+91 98000 11223',
        calendar: true,
        analytics: true,
        assignWork: true,
        kbEdit: true,
        leads: true,
      },
      {
        email: 'physio@apexdemo.com',
        role: 'physiotherapist',
        firstName: 'Dr. Maya',
        lastName: 'Nair',
        profession: 'physiotherapist',
        amsRole: null,
        mobile: '+91 98000 22334',
        calendar: true,
        analytics: true,
        assignWork: true,
        kbEdit: false,
        leads: false,
      },
      {
        email: 'scientist@apexdemo.com',
        role: 'sports_scientist',
        firstName: 'Liam',
        lastName: 'Carter',
        profession: 'sports_scientist',
        amsRole: 'sports_scientist',
        mobile: '+91 98000 33445',
        calendar: true,
        analytics: true,
        assignWork: true,
        kbEdit: false,
        leads: false,
      },
      {
        email: 'coach@apexdemo.com',
        role: 'coach',
        firstName: 'Vikram',
        lastName: 'Rao',
        profession: 'coach',
        amsRole: 'coach',
        mobile: '+91 98000 44556',
        calendar: true,
        analytics: false,
        assignWork: true,
        kbEdit: false,
        leads: false,
      },
      {
        email: 'foe@apexdemo.com',
        role: 'foe',
        firstName: 'Priya',
        lastName: 'Verma',
        profession: 'foe',
        amsRole: null,
        mobile: '+91 98000 55667',
        calendar: true,
        analytics: true,
        assignWork: false,
        kbEdit: false,
        leads: true,
      },
    ];

    const userMap = {};
    for (const s of staffDefs) {
      const uid = crypto.randomUUID();
      await client.query(
        `INSERT INTO users (id, email, password_hash, role, is_active)
         VALUES ($1, $2, $3, $4, true)`,
        [uid, s.email, passwordHash, s.role]
      );
      await client.query(
        `INSERT INTO profiles (
          id, first_name, last_name, organization_id, is_approved, is_active,
          ams_role, profession, mobile_no,
          has_calendar_access, has_analytics_access, has_assign_work_access, has_kb_edit_access, has_leads_access
        ) VALUES ($1,$2,$3,$4,true,true,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          uid,
          s.firstName,
          s.lastName,
          orgId,
          s.amsRole,
          s.profession,
          s.mobile,
          s.calendar,
          s.analytics,
          s.assignWork,
          s.kbEdit,
          s.leads,
        ]
      );
      await client.query(
        `INSERT INTO user_organizations (user_id, organization_id, role)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [uid, orgId, s.role === 'admin' ? 'admin' : 'member']
      );

      if (['physiotherapist', 'sports_scientist'].includes(s.profession)) {
        await autoAllocateStaffServices(uid, s.profession, orgId, client);
        await client.query(
          `INSERT INTO staff_schedules (organization_id, consultant_id, shift_start, shift_end)
           VALUES ($1, $2, '09:00:00', '18:00:00') ON CONFLICT (consultant_id) DO NOTHING`,
          [orgId, uid]
        );
        for (let day = 1; day <= 6; day++) {
          await client.query(
            `INSERT INTO consultantavailability (organization_id, consultant_id, day_of_week, start_time, end_time, slot_duration_interval)
             VALUES ($1, $2, $3, '09:00:00', '18:00:00', 60)
             ON CONFLICT (consultant_id, day_of_week) DO NOTHING`,
            [orgId, uid, day]
          );
        }
      }
      userMap[s.role] = uid;
    }

    // Create TeamComms default channels + HubBot
    await client.query(
      `INSERT INTO chat_bots (organization_id, name, description)
       VALUES ($1, 'HubBot', 'Automated system notifications from Sports Health Hub')
       ON CONFLICT (organization_id, name) DO NOTHING`,
      [orgId]
    );
    const generalChan = await client.query(
      `INSERT INTO chat_channels (organization_id, name, description, channel_type, created_by, is_default)
       VALUES ($1, 'general', 'Organization-wide announcements and team chat', 'public', $2, true)
       RETURNING id`,
      [orgId, userMap.admin]
    );
    const notifChan = await client.query(
      `INSERT INTO chat_channels (organization_id, name, description, channel_type, created_by, is_default)
       VALUES ($1, 'hub-notifications', 'Automated alerts from Hub modules', 'public', $2, true)
       RETURNING id`,
      [orgId, userMap.admin]
    );
    for (const uid of Object.values(userMap)) {
      for (const chId of [generalChan.rows[0].id, notifChan.rows[0].id]) {
        await client.query(
          `INSERT INTO channel_members (channel_id, user_id, role)
           VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`,
          [chId, uid]
        );
      }
    }
    await client.query(
      `INSERT INTO chat_messages (organization_id, channel_id, user_id, message_type, content)
       VALUES ($1, $2, $3, 'user', 'Welcome to Apex Sports Health Demo! All modules are ready for walkthroughs.')`,
      [orgId, generalChan.rows[0].id, userMap.admin]
    );

    // Create Packages
    const packagesDefs = [
      {
        name: 'Physio Recovery 5-Pack',
        description: '5 one-on-one physiotherapy & manual therapy sessions',
        price: 6500,
        category: 'Physiotherapy',
        serviceName: 'Physiotherapy',
        sessionsIncluded: 5,
      },
      {
        name: 'Athlete Performance Assessment',
        description: 'Complete sports science testing & biomechanical screen',
        price: 3500,
        category: 'Diagnostics',
        serviceName: 'Performance Assessment',
        sessionsIncluded: 1,
      },
      {
        name: 'Strength & Rehab 10-Pack',
        description: '10 supervised return-to-play strength & conditioning sessions',
        price: 11000,
        category: 'Training',
        serviceName: 'Training',
        sessionsIncluded: 10,
      },
    ];

    const pkgIds = [];
    for (const p of packagesDefs) {
      const pRes = await client.query(
        `INSERT INTO packages (organization_id, name, description, price, category, tax_amount)
         VALUES ($1, $2, $3, $4, $5, 0) RETURNING id`,
        [orgId, p.name, p.description, p.price, p.category]
      );
      const pid = pRes.rows[0].id;
      const sid = serviceByName.get(p.serviceName);
      if (sid) {
        await client.query(
          `INSERT INTO packageservices (package_id, service_id, sessions_included) VALUES ($1, $2, $3)`,
          [pid, sid, p.sessionsIncluded]
        );
      }
      pkgIds.push({ id: pid, ...p, serviceId: sid });
    }

    // Create 5 Dummy Clients / Athletes
    const athleteUserId = crypto.randomUUID();
    await client.query(
      `INSERT INTO users (id, email, password_hash, role, is_active)
       VALUES ($1, 'athlete@apexdemo.com', $2, 'athlete', true)`,
      [athleteUserId, passwordHash]
    );
    await client.query(
      `INSERT INTO profiles (id, first_name, last_name, organization_id, is_approved, is_active, uhid, ams_role, mobile_no)
       VALUES ($1, 'Aarav', 'Mehta', $2, true, true, 'APX11260001', 'athlete', '+91 98111 00001')`,
      [athleteUserId, orgId]
    );

    const clientsDefs = [
      {
        uhid: 'APX11260001',
        firstName: 'Aarav',
        lastName: 'Mehta',
        gender: 'Male',
        mobile: '+91 98111 00001',
        email: 'athlete@apexdemo.com',
        dob: '2001-05-14',
        age: 25,
        sport: 'Badminton',
        athleteType: 'Elite Athlete',
        orgName: 'Apex Athletics Academy',
        bloodGroup: 'O+',
        city: 'Bengaluru',
        state: 'Karnataka',
        isVip: true,
        profileId: athleteUserId,
        consultantId: userMap.physiotherapist,
        scientistId: userMap.sports_scientist,
      },
      {
        uhid: 'APX11260002',
        firstName: 'Sneha',
        lastName: 'Kulkarni',
        gender: 'Female',
        mobile: '+91 98111 00002',
        email: 'sneha.demo@apexdemo.com',
        dob: '2003-09-22',
        age: 23,
        sport: 'Tennis',
        athleteType: 'Competitive Athlete',
        orgName: 'Metro Badminton Club',
        bloodGroup: 'A+',
        city: 'Bengaluru',
        state: 'Karnataka',
        isVip: false,
        profileId: null,
        consultantId: userMap.physiotherapist,
        scientistId: userMap.sports_scientist,
      },
      {
        uhid: 'APX11260003',
        firstName: 'Rohan',
        lastName: 'Deshmukh',
        gender: 'Male',
        mobile: '+91 98111 00003',
        email: 'rohan.demo@apexdemo.com',
        dob: '2004-02-10',
        age: 22,
        sport: 'Cricket',
        athleteType: 'Academy Athlete',
        orgName: 'Apex Athletics Academy',
        bloodGroup: 'B+',
        city: 'Pune',
        state: 'Maharashtra',
        isVip: false,
        profileId: null,
        consultantId: userMap.physiotherapist,
        scientistId: userMap.sports_scientist,
      },
      {
        uhid: 'APX11260004',
        firstName: 'Ananya',
        lastName: 'Iyer',
        gender: 'Female',
        mobile: '+91 98111 00004',
        email: 'ananya.demo@apexdemo.com',
        dob: '1997-11-03',
        age: 29,
        sport: 'Running',
        athleteType: 'Recreational Athlete',
        orgName: null,
        bloodGroup: 'AB+',
        city: 'Bengaluru',
        state: 'Karnataka',
        isVip: false,
        profileId: null,
        consultantId: userMap.physiotherapist,
        scientistId: userMap.sports_scientist,
      },
      {
        uhid: 'APX11260005',
        firstName: 'Kabir',
        lastName: 'Singh',
        gender: 'Male',
        mobile: '+91 98111 00005',
        email: 'kabir.demo@apexdemo.com',
        dob: '2000-07-19',
        age: 26,
        sport: 'Football',
        athleteType: 'Semi-Pro Athlete',
        orgName: 'Apex Athletics Academy',
        bloodGroup: 'O-',
        city: 'Bengaluru',
        state: 'Karnataka',
        isVip: true,
        profileId: null,
        consultantId: userMap.physiotherapist,
        scientistId: userMap.sports_scientist,
      },
    ];

    const clientIds = [];
    for (const c of clientsDefs) {
      const cRes = await client.query(
        `INSERT INTO clients (
          organization_id, location_id, uhid, first_name, last_name, gender, mobile_no,
          email, dob, age, sport, athlete_type, org_name, blood_group, city, state,
          is_vip, referral_source, assigned_consultant_id, primary_scientist_id, profile_id, created_by
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'Coach Referral',$18,$19,$20,$21)
        RETURNING id`,
        [
          orgId,
          mainLocId,
          c.uhid,
          c.firstName,
          c.lastName,
          c.gender,
          c.mobile,
          c.email,
          c.dob,
          c.age,
          c.sport,
          c.athleteType,
          c.orgName,
          c.bloodGroup,
          c.city,
          c.state,
          c.isVip,
          c.consultantId,
          c.scientistId,
          c.profileId,
          userMap.admin,
        ]
      );
      clientIds.push(cRes.rows[0].id);
    }

    // Update UHID sequence for current month/year
    const now = new Date();
    const ym =
      String(now.getMonth() + 1).padStart(2, '0') +
      String(now.getFullYear() % 100).padStart(2, '0');
    await client.query(
      `INSERT INTO uhidsequences (organization_id, year_month, last_serial)
       VALUES ($1, $2, 5)
       ON CONFLICT (organization_id, year_month) DO UPDATE SET last_serial = 5`,
      [orgId, ym]
    );

    // Create Bills, Bill Items, Bill Payments, and Entitlements for first 3 clients
    const entIds = [];
    for (let i = 0; i < 3; i++) {
      const pkg = pkgIds[i];
      const cid = clientIds[i];
      const isPaid = i < 2;
      const billRes = await client.query(
        `INSERT INTO bills (
          organization_id, client_id, package_id, amount, discount, tax_amount, total,
          status, billed_by_id, billed_by_name, payment_method, notes
        ) VALUES ($1,$2,$3,$4,0,0,$4,$5,$6,'Alex Morgan',$7,'Demo billing record')
        RETURNING id`,
        [
          orgId,
          cid,
          pkg.id,
          pkg.price,
          isPaid ? 'paid' : 'unpaid',
          userMap.admin,
          isPaid ? 'UPI' : null,
        ]
      );
      const billId = billRes.rows[0].id;

      const biRes = await client.query(
        `INSERT INTO billitems (organization_id, bill_id, package_id, amount, discount, tax_amount, total)
         VALUES ($1,$2,$3,$4,0,0,$4) RETURNING id`,
        [orgId, billId, pkg.id, pkg.price]
      );

      if (isPaid) {
        await client.query(
          `INSERT INTO billpayments (organization_id, bill_id, client_id, amount, payment_method, transaction_id, recorded_by)
           VALUES ($1,$2,$3,$4,'UPI',$5,$6)`,
          [orgId, billId, cid, pkg.price, `DEMO-TXN-${1001 + i}`, userMap.admin]
        );
      }

      const entRes = await client.query(
        `INSERT INTO cliententitlements (
          organization_id, client_id, invoice_id, package_id, service_id,
          service_type, granted_sessions, sessions_used, status, bill_item_id
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active',$9)
        RETURNING id`,
        [
          orgId,
          cid,
          billId,
          pkg.id,
          pkg.serviceId,
          pkg.serviceName,
          pkg.sessionsIncluded,
          i === 0 ? 1 : 0,
          biRes.rows[0].id,
        ]
      );
      entIds.push(entRes.rows[0].id);
    }

    // Create Clinical Injuries, Rehab Progress & Client Cases
    const inj1 = await client.query(
      `INSERT INTO injuries (
        organization_id, client_id, diagnosis, injury_type, region, status, side, onset, mechanism, notes
      ) VALUES ($1,$2,'Patellar Tendinopathy','Tendinopathy','Knee','Rehab','Right','Gradual','Jump-landing overload in badminton','Responding well to eccentric loading')
      RETURNING id`,
      [orgId, clientIds[0]]
    );
    await client.query(
      `INSERT INTO rehab_progress (injury_id, status, notes, metrics, recorded_by)
       VALUES ($1, 'Rehab', 'Pain reduced from 6/10 to 3/10 during decline squat.', '{"vas_pain": 3, "stage": "Phase 2 Strength"}'::jsonb, $2)`,
      [inj1.rows[0].id, userMap.physiotherapist]
    );

    await client.query(
      `INSERT INTO injuries (
        organization_id, client_id, diagnosis, injury_type, region, status, side, onset, mechanism, notes
      ) VALUES ($1,$2,'Rotator Cuff Impingement','Impingement','Shoulder','Active','Right','Gradual','Overhead serve volume','Initial scapular control protocol started')`,
      [orgId, clientIds[1]]
    );

    const case1 = await client.query(
      `INSERT INTO client_cases (
        organization_id, client_id, case_number, status, chief_complaint,
        created_by, referral_source, onset, mechanism, pain_score,
        body_region, injury_type, severity, provisional_diagnosis,
        short_term_goals, long_term_goals, treatment_plan
      ) VALUES (
        $1,$2,'APX-2026-0001','open','Right anterior knee pain during lunges and smash landings',
        $3,'Coach Referral','Gradual','Repetitive jump-landing overload',4,
        'Knee','Tendinopathy','Moderate','Right Patellar Tendinopathy',
        'Reduce VAS pain < 2/10 and restore isometric quad strength',
        'Full return to competitive badminton singles within 6 weeks',
        'Isometric holds -> Heavy Slow Resistance -> Plyometric progression'
      ) RETURNING id`,
      [orgId, clientIds[0], userMap.physiotherapist]
    );

    // Create Sessions (Yesterday completed, Today planned & checked in, Tomorrow planned)
    const mkTime = (dayOffset, hour, min = 0) => {
      const d = new Date();
      d.setDate(d.getDate() + dayOffset);
      d.setHours(hour, min, 0, 0);
      return d.toISOString();
    };

    const sess1 = await client.query(
      `INSERT INTO sessions (
        organization_id, client_id, therapist_id, entitlement_id, service_id,
        service_type, session_mode, scheduled_start, scheduled_end, actual_start, actual_end,
        status, session_location, session_notes, case_id, created_by, source_console
      ) VALUES ($1,$2,$3,$4,$5,'Physiotherapy','Individual',$6,$7,$6,$7,'Completed','Rehab & Recovery Wing','Completed Phase 2 eccentric loading and soft-tissue release.',$8,$9,'clinical')
      RETURNING id`,
      [
        orgId,
        clientIds[0],
        userMap.physiotherapist,
        entIds[0],
        serviceByName.get('Physiotherapy'),
        mkTime(-1, 10, 0),
        mkTime(-1, 11, 0),
        case1.rows[0].id,
        userMap.foe,
      ]
    );

    await client.query(
      `INSERT INTO physiosessiondetails (
        session_id, injury_id, pain_score, modality_used, treatment_type,
        manual_therapy, exercise_given, range_of_motion, strength_progress, clinical_notes, next_plan
      ) VALUES ($1,$2,3,'Ultrasound + Dry Needling','Rehab Exercise','Patellar tendon mobilization','Decline squats 3x15, Spanish squats 4x45s','Full 0-135 deg flexion','Quad LSI 88%','Good tolerance to increased load','Progress to split-squat holds next session')`,
      [sess1.rows[0].id, inj1.rows[0].id]
    );

    await client.query(
      `INSERT INTO sessions (
        organization_id, client_id, therapist_id, service_id,
        service_type, session_mode, scheduled_start, scheduled_end,
        status, session_location, session_notes, created_by, source_console
      ) VALUES ($1,$2,$3,$4,'Physiotherapy','Individual',$5,$6,'Planned','Rehab & Recovery Wing','Follow-up shoulder assessment & scapular stability',$7,'foe')`,
      [
        orgId,
        clientIds[1],
        userMap.physiotherapist,
        serviceByName.get('Physiotherapy'),
        mkTime(0, 15, 0),
        mkTime(0, 16, 0),
        userMap.foe,
      ]
    );

    await client.query(
      `INSERT INTO sessions (
        organization_id, client_id, scientist_id, entitlement_id, service_id,
        service_type, session_mode, scheduled_start, scheduled_end,
        status, session_location, session_notes, created_by, source_console
      ) VALUES ($1,$2,$3,$4,$5,'Performance Assessment','Individual',$6,$7,'Planned','Main Performance Arena','Force plate CMJ & sprint timing battery',$8,'sports_scientist')`,
      [
        orgId,
        clientIds[2],
        userMap.sports_scientist,
        entIds[2],
        serviceByName.get('Performance Assessment'),
        mkTime(0, 17, 0),
        mkTime(0, 18, 0),
        userMap.admin,
      ]
    );

    await client.query(
      `INSERT INTO sessions (
        organization_id, client_id, therapist_id, service_id,
        service_type, session_mode, scheduled_start, scheduled_end,
        status, session_location, session_notes, created_by, source_console
      ) VALUES ($1,$2,$3,$4,'Consultation','Individual',$5,$6,'Planned','Main Performance Arena','Gait & running biomechanics initial consult',$7,'foe')`,
      [
        orgId,
        clientIds[3],
        userMap.physiotherapist,
        serviceByName.get('Consultation'),
        mkTime(1, 11, 0),
        mkTime(1, 12, 0),
        userMap.foe,
      ]
    );

    // Enquiries / CRM Leads
    const enq1 = await client.query(
      `INSERT INTO enquiries (
        organization_id, first_name, last_name, mobile_no, email, looking_for,
        preferred_call_time, referral_source, work_place, notes, status, lead_temperature, next_follow_up_at
      ) VALUES ($1,'Ishaan','Kapoor','+91 98222 10001','ishaan.lead@example.com','ACL Rehab & Return to Play','Morning (10 AM - 12 PM)','Instagram','Bengaluru FC Academy','Interested in 10-session rehab package','pending','hot',NOW() + INTERVAL '1 day')
      RETURNING id`,
      [orgId]
    );
    await client.query(
      `INSERT INTO enquiryinteractions (enquiry_id, interaction_type, response_text, follow_up_required, follow_up_at, disposition, created_by)
       VALUES ($1,'call','Spoke regarding ACL post-op week 12 program. Wants trial physio slot tomorrow.',true,NOW() + INTERVAL '1 day','Callback Requested',$2)`,
      [enq1.rows[0].id, userMap.foe]
    );

    await client.query(
      `INSERT INTO enquiries (
        organization_id, first_name, last_name, mobile_no, email, looking_for,
        preferred_call_time, referral_source, notes, status, lead_temperature
      ) VALUES
      ($1,'Meera','Joshi','+91 98222 10002','meera.lead@example.com','Sports Nutrition Plan','Evening (5 PM - 7 PM)','Google Search','Marathon nutrition consult enquiry','contacted','warm'),
      ($1,'Dev','Chatterjee','+91 98222 10003','dev.lead@example.com','Performance Testing','Afternoon (2 PM - 4 PM)','Coach Referral','Scheduled baseline assessment','converted','hot')`,
      [orgId]
    );

    // Wellness Log for Aarav (athlete)
    await client.query(
      `INSERT INTO wellness_logs (organization_id, athlete_id, sleep_score, stress_level, soreness_level, fatigue_level)
       VALUES ($1, $2, 8, 3, 4, 3)`,
      [orgId, athleteUserId]
    );

    // Performance Assessment sample
    await client.query(
      `INSERT INTO performance_assessments (
        organization_id, org_id, athlete_id, assessor_id, recorded_by,
        category, test_name, metrics, batch_or_squad, overall_impression, status
      ) VALUES (
        $1, $1, $2, $3, $3,
        'Power & Speed', 'Countermovement Jump & 10m Sprint',
        '{"cmj_height_cm": 44.2, "rsi_mod": 0.58, "sprint_10m_sec": 1.72, "asymmetry_pct": 4.1}'::jsonb,
        'Badminton Elite Squad',
        'Strong concentric impulse; minor 4.1% right-side landing asymmetry being addressed in rehab.',
        'completed'
      )`,
      [orgId, clientIds[0], userMap.sports_scientist]
    );

    await client.query('COMMIT');
    console.log('✅ Demo organization and dummy records seeded successfully!');
    console.log({
      organizationId: orgId,
      organizationName: 'Apex Sports Health Demo',
      orgCode: DEMO_ORG_CODE,
      superAdminEmail: process.env.SUPER_ADMIN_EMAIL || 'superadmin@ishpodemo.com',
      orgAdminEmail: 'admin@apexdemo.com',
      password: DEMO_PASSWORD,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Demo seeding failed:', err);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

runDemoSeed();
