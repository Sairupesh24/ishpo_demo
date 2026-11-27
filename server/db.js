import pg from 'pg';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import dotenv from 'dotenv';
import * as XLSX from 'xlsx';
import { seedKnowledgeBase } from './knowledgeBaseSeed.js';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('[DB] DATABASE_URL environment variable is required.');
}

const isLocalDb = connectionString.includes('localhost') || connectionString.includes('127.0.0.1');
const pool = new Pool({
  connectionString,
  ...(isLocalDb ? {} : { ssl: { rejectUnauthorized: false } }),
});

// We wrap queries in a helper so we can keep the rest of the app's 'db.query' signature similar to SQLite if possible, or we just export the pool.
export const db = pool;

async function runMigrations() {
  try {
    // Create organizations table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS organizations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        deleted_at TIMESTAMPTZ,
        org_code TEXT,
        slug TEXT,
        subscription_plan TEXT DEFAULT 'pro',
        status TEXT DEFAULT 'active',
        uhid_prefix TEXT,
        logo_url TEXT,
        official_name TEXT,
        official_address TEXT,
        contact_email TEXT,
        contact_phone TEXT,
        clinic_latitude NUMERIC,
        clinic_longitude NUMERIC,
        geofence_radius NUMERIC,
        enable_geofencing BOOLEAN DEFAULT FALSE,
        enable_ip_locking BOOLEAN DEFAULT FALSE,
        allowed_ips TEXT,
        allow_custom_duration BOOLEAN DEFAULT FALSE,
        default_slot_duration INTEGER DEFAULT 60
      )
    `);

    // Safely add missing columns to organizations for existing installations
    const orgColumns = ['slug', 'subscription_plan', 'status'];
    for (const col of orgColumns) {
      try {
        await pool.query(`ALTER TABLE organizations ADD COLUMN ${col} TEXT;`);
        if (col === 'status') {
          await pool.query(`UPDATE organizations SET status = 'active' WHERE status IS NULL;`);
        }
        if (col === 'subscription_plan') {
          await pool.query(`UPDATE organizations SET subscription_plan = 'pro' WHERE subscription_plan IS NULL;`);
        }
      } catch (e) {
        // Column probably exists
      }
    }
    
    // Additional safe migrations for other types
    try {
      await pool.query(`ALTER TABLE organizations ADD COLUMN enabled_modules TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE organizations ADD COLUMN allow_custom_duration BOOLEAN DEFAULT FALSE;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE organizations ADD COLUMN default_slot_duration INTEGER DEFAULT 60;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE organizations ADD COLUMN default_slot_capacity INTEGER DEFAULT 2;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE organizations ADD COLUMN custom_specialist_settings JSONB DEFAULT '{}'::jsonb;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS enquiry_form_config JSONB DEFAULT '{}'::jsonb;`);
    } catch (e) {}
    try {
      // Default auto clock-out time — staff who forget to check out are auto-checked-out at this time
      await pool.query(`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS default_checkout_time TIME DEFAULT '18:00:00';`);
      await pool.query(`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS default_shift_end_time TIME DEFAULT '18:00:00';`);
      await pool.query(`ALTER TABLE organizations ALTER COLUMN default_checkout_time SET DEFAULT '18:00:00';`);
      await pool.query(`ALTER TABLE organizations ALTER COLUMN default_shift_end_time SET DEFAULT '18:00:00';`);
      await pool.query(`UPDATE organizations SET default_checkout_time = '18:00:00' WHERE default_checkout_time = '22:00:00' OR default_checkout_time IS NULL;`);
      await pool.query(`UPDATE organizations SET default_shift_end_time = '18:00:00' WHERE default_shift_end_time = '22:00:00' OR default_shift_end_time IS NULL;`);

      // Update historical auto clock-out logs created at 22:00:00 to 18:00:00
      await pool.query(`
        UPDATE hrattendancelogs
        SET created_at = (date_trunc('day', created_at AT TIME ZONE 'Asia/Kolkata') + TIME '18:00:00') AT TIME ZONE 'Asia/Kolkata',
            metadata = jsonb_set(
              jsonb_set(
                metadata,
                '{default_checkout_time}',
                '"18:00"'
              ),
              '{remark}',
              '"Auto clock-out applied. Staff did not manually check out. Default shift end time (18:00) was enforced."'
            ),
            remark = 'Auto clock-out applied. Staff did not manually check out. Default shift end time (18:00) was enforced.'
        WHERE (type = 'check_out' OR type = 'missed_check_out')
          AND metadata->>'auto_checkout' = 'true'
          AND (created_at::time = '22:00:00' OR metadata->>'default_checkout_time' = '22:00');
      `);
    } catch (e) {
      console.error('[AUTO CHECKOUT MIGRATION ERROR]', e.message);
    }

    // Create Planner tables
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS planner_projects (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          organization_id UUID,
          name TEXT NOT NULL,
          code TEXT NOT NULL,
          description TEXT,
          department TEXT DEFAULT 'General',
          priority TEXT DEFAULT 'medium',
          health TEXT DEFAULT 'on_track',
          status TEXT DEFAULT 'active',
          progress INTEGER DEFAULT 0,
          start_date DATE,
          target_date DATE,
          budget NUMERIC(15,2) DEFAULT 0.00,
          currency TEXT DEFAULT 'INR',
          owner_id UUID,
          manager_id UUID,
          portfolio_id UUID,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          deleted_at TIMESTAMPTZ
        );

        CREATE TABLE IF NOT EXISTS planner_workstreams (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          project_id UUID REFERENCES planner_projects(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          color TEXT DEFAULT 'hsl(251 74% 60%)',
          sort_order INTEGER DEFAULT 0,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS planner_work_items (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          project_id UUID REFERENCES planner_projects(id) ON DELETE CASCADE,
          workstream_id UUID REFERENCES planner_workstreams(id) ON DELETE SET NULL,
          parent_id UUID REFERENCES planner_work_items(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT DEFAULT 'planned',
          priority TEXT DEFAULT 'medium',
          assignee_id UUID,
          creator_id UUID,
          sprint_id UUID,
          start_date DATE,
          due_date DATE,
          estimated_hours NUMERIC(8,2) DEFAULT 0.00,
          actual_hours NUMERIC(8,2) DEFAULT 0.00,
          is_milestone BOOLEAN DEFAULT FALSE,
          is_critical BOOLEAN DEFAULT FALSE,
          sort_order INTEGER DEFAULT 0,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          deleted_at TIMESTAMPTZ
        );

        CREATE TABLE IF NOT EXISTS planner_dependencies (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          predecessor_id UUID REFERENCES planner_work_items(id) ON DELETE CASCADE,
          successor_id UUID REFERENCES planner_work_items(id) ON DELETE CASCADE,
          type TEXT DEFAULT 'FS',
          lag_days INTEGER DEFAULT 0,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(predecessor_id, successor_id)
        );

        CREATE TABLE IF NOT EXISTS planner_daily_tasks (
          id TEXT PRIMARY KEY,
          organization_id UUID,
          title TEXT NOT NULL,
          description TEXT,
          date TEXT NOT NULL,
          time_mode TEXT,
          start_time TEXT,
          end_time TEXT,
          has_time_slot BOOLEAN DEFAULT FALSE,
          is_set_time BOOLEAN DEFAULT FALSE,
          deadline TEXT,
          deadline_time TEXT,
          category TEXT DEFAULT 'other',
          priority TEXT DEFAULT 'medium',
          status TEXT DEFAULT 'scheduled',
          task_type TEXT DEFAULT 'individual',
          assigner_id TEXT,
          assigner_name TEXT,
          assignee_id TEXT,
          assignee_name TEXT,
          team_id TEXT,
          team_name TEXT,
          creator_id TEXT,
          creator_name TEXT,
          requires_approval BOOLEAN DEFAULT FALSE,
          approver_id TEXT,
          approver_name TEXT,
          approval_status TEXT,
          approval_note TEXT,
          rejection_reason TEXT,
          reviewed_at TEXT,
          completed_at TEXT,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          deleted_at TIMESTAMPTZ
        );

        CREATE TABLE IF NOT EXISTS planner_teams (
          id TEXT PRIMARY KEY,
          organization_id UUID,
          name TEXT NOT NULL,
          code TEXT NOT NULL,
          department TEXT NOT NULL,
          description TEXT,
          color TEXT,
          lead_id TEXT,
          lead_name TEXT,
          member_ids JSONB DEFAULT '[]'::jsonb,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          deleted_at TIMESTAMPTZ
        );

        CREATE TABLE IF NOT EXISTS planner_settings (
          id TEXT PRIMARY KEY,
          organization_id UUID,
          settings JSONB NOT NULL,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        );
      `);
    } catch (err) {
      console.error('[PLANNER MIGRATION ERROR]', err.message);
    }


    // Create users table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT,
        role TEXT NOT NULL DEFAULT 'user',
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add password_hash, is_active, and deleted_at to existing users table if they don't exist
    try {
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;`);
    } catch (e) {}

    // Create profiles table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS profiles (
        id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        first_name TEXT NOT NULL,
        last_name TEXT NOT NULL,
        organization_id UUID REFERENCES organizations(id) ON DELETE SET NULL,
        is_approved BOOLEAN DEFAULT FALSE,
        uhid TEXT,
        ams_role TEXT,
        profession TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to profiles
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN avatar_url TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN mobile_no TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN has_calendar_access BOOLEAN DEFAULT FALSE;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN has_analytics_access BOOLEAN DEFAULT FALSE;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN has_assign_work_access BOOLEAN DEFAULT FALSE;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN allowed_consoles TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN approved_by UUID REFERENCES profiles(id) ON DELETE SET NULL;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN approved_at TIMESTAMPTZ;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS has_kb_edit_access BOOLEAN DEFAULT FALSE;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE profiles ADD COLUMN IF NOT EXISTS has_leads_access BOOLEAN DEFAULT FALSE;`);
    } catch (e) {}


    // Create authsessions table for OTP
    await pool.query(`
      CREATE TABLE IF NOT EXISTS authsessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL,
        otp_code TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);

    // --- Client Management Tables ---

    // locations table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS locations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        address TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // clients table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS clients (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        location_id UUID REFERENCES locations(id),
        uhid TEXT NOT NULL UNIQUE,
        registered_on TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        honorific TEXT,
        first_name TEXT NOT NULL,
        middle_name TEXT,
        last_name TEXT NOT NULL,
        gender TEXT,
        mobile_no TEXT NOT NULL,
        aadhaar_no TEXT,
        blood_group TEXT,
        dob DATE,
        age INT,
        email TEXT,
        alternate_mobile_no TEXT,
        occupation TEXT,
        sport TEXT,
        athlete_type TEXT,
        org_name TEXT,
        address TEXT,
        locality TEXT,
        pincode TEXT,
        city TEXT,
        district TEXT,
        state TEXT,
        country TEXT DEFAULT 'India',
        has_insurance BOOLEAN DEFAULT false,
        insurance_provider TEXT,
        insurance_policy_no TEXT,
        insurance_validity DATE,
        insurance_coverage_amount NUMERIC,
        is_vip BOOLEAN DEFAULT false,
        referral_source TEXT,
        referral_source_detail TEXT,
        assigned_consultant_id UUID REFERENCES users(id),
        created_by UUID REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // enquiries
    await pool.query(`
      CREATE TABLE IF NOT EXISTS enquiries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        first_name TEXT NOT NULL,
        last_name TEXT,
        mobile_no TEXT NOT NULL,
        email TEXT,
        looking_for TEXT,
        preferred_call_time TEXT,
        referral_source TEXT,
        referral_details TEXT,
        work_place TEXT,
        notes TEXT,
        status TEXT DEFAULT 'pending',
        linked_client_id UUID REFERENCES clients(id) ON DELETE SET NULL,
        next_follow_up_at TIMESTAMPTZ,
        last_interaction_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Enquiry Interactions
    await pool.query(`
      CREATE TABLE IF NOT EXISTS enquiryinteractions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        enquiry_id UUID NOT NULL REFERENCES enquiries(id) ON DELETE CASCADE,
        interaction_type TEXT NOT NULL,
        response_text TEXT,
        follow_up_required BOOLEAN DEFAULT false,
        follow_up_at TIMESTAMPTZ,
        created_by UUID REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns for enquiries and interactions
    const enqCols = [
        ['enquiries', 'next_follow_up_at', 'TIMESTAMPTZ'],
        ['enquiries', 'last_interaction_at', 'TIMESTAMPTZ'],
        ['enquiries', 'lead_temperature', "TEXT DEFAULT 'warm'"],
        ['enquiryinteractions', 'follow_up_required', 'BOOLEAN DEFAULT false'],
        ['enquiryinteractions', 'follow_up_at', 'TIMESTAMPTZ'],
        ['enquiryinteractions', 'follow_up_note', 'TEXT'],
        ['enquiryinteractions', 'disposition', 'TEXT'],
        ['enquiryinteractions', 'metadata', "JSONB DEFAULT '{}'::jsonb"]
    ];
    for (const [table, col, type] of enqCols) {
        try {
            await pool.query(`ALTER TABLE ${table} ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }

    // Ensure all organizations have slugs assigned and index exists
    try {
        await pool.query(`
            UPDATE organizations 
            SET slug = 'cssh' 
            WHERE (slug IS NULL OR slug = '') AND (name ILIKE '%spine%' OR org_code = '449158');
            UPDATE organizations 
            SET slug = 'main-clinic' 
            WHERE (slug IS NULL OR slug = '') AND (name ILIKE '%main%' OR org_code = '123456');
            UPDATE organizations 
            SET slug = LOWER(REGEXP_REPLACE(name, '[^a-zA-Z0-9]+', '-', 'g'))
            WHERE slug IS NULL OR slug = '';
            CREATE INDEX IF NOT EXISTS idx_organizations_slug ON organizations (slug);
        `);
    } catch (e) {
        console.warn("[DB] Organization slug migration:", e.message);
    }

    // Client Admin Notes
    await pool.query(`
      CREATE TABLE IF NOT EXISTS clientadminnotes (
        client_id UUID PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
        remarks TEXT NOT NULL,
        updated_by UUID REFERENCES users(id),
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Client Form Field Config
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_field_config (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        field_name TEXT NOT NULL,
        is_mandatory BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(organization_id, field_name)
      )
    `);

    // Nutrition Assessments Table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS nutrition_assessments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        nutritionist_id UUID REFERENCES users(id) ON DELETE SET NULL,
        name TEXT,
        age INT,
        gender TEXT,
        profession TEXT,
        client_type TEXT DEFAULT 'athlete',
        sport TEXT,
        position TEXT,
        training_age TEXT,
        competition_level TEXT,
        exercise BOOLEAN DEFAULT TRUE,
        exercise_duration TEXT,
        training_sessions_count INT,
        exercise_type TEXT,
        height_cm NUMERIC,
        weight_kg NUMERIC,
        body_fat_pct NUMERIC,
        muscle_mass_kg NUMERIC,
        bmi NUMERIC,
        complaints TEXT,
        biochemical_interpretations TEXT,
        medical_history TEXT,
        other_medications TEXT,
        allergies_intolerances JSONB DEFAULT '[]'::jsonb,
        dietary_preference TEXT DEFAULT 'Non-Vegetarian',
        sleep_duration_hours NUMERIC,
        daily_fluid_intake_l NUMERIC,
        timeline_recall JSONB DEFAULT '{}'::jsonb,
        session_1 JSONB DEFAULT '{}'::jsonb,
        session_2 JSONB DEFAULT '{}'::jsonb,
        supplements JSONB DEFAULT '[]'::jsonb,
        observations TEXT,
        goal TEXT,
        advice_prescription TEXT,
        taken_by TEXT,
        assessment_date TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Client Documents
    await pool.query(`
      CREATE TABLE IF NOT EXISTS clientdocuments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        document_name TEXT NOT NULL,
        category TEXT,
        document_type TEXT,
        file_path TEXT NOT NULL,
        uploaded_by UUID REFERENCES users(id),
        uploaded_by_role TEXT,
        notes TEXT,
        access_level TEXT DEFAULT 'Medical_Staff_Only',
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to clientdocuments
    const docCols = ['category', 'uploaded_by_role', 'notes', 'access_level'];
    for (const col of docCols) {
        try {
            await pool.query(`ALTER TABLE clientdocuments ADD COLUMN ${col} TEXT;`);
        } catch (e) {}
    }

    // Safely add profile_id to clients
    try {
        await pool.query(`ALTER TABLE clients ADD COLUMN profile_id UUID REFERENCES profiles(id) ON DELETE SET NULL;`);
    } catch (e) {}

    // Safely add primary_scientist_id to clients
    try {
        await pool.query(`ALTER TABLE clients ADD COLUMN primary_scientist_id UUID REFERENCES profiles(id) ON DELETE SET NULL;`);
    } catch (e) {}

    // Safely add deleted_at to clients
    try {
        await pool.query(`ALTER TABLE clients ADD COLUMN deleted_at TIMESTAMPTZ;`);
    } catch (e) {}

    // Safely add athlete_id to scientific_resources
    try {
        await pool.query(`ALTER TABLE scientific_resources ADD COLUMN athlete_id UUID REFERENCES clients(id) ON DELETE SET NULL;`);
    } catch (e) {}

    // UHID sequence tracking
    await pool.query(`
      CREATE TABLE IF NOT EXISTS uhidsequences (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        year_month TEXT NOT NULL,
        last_serial INT NOT NULL DEFAULT 0,
        UNIQUE(organization_id, year_month)
      )
    `);

    // Client organizations
    await pool.query(`
      CREATE TABLE IF NOT EXISTS Clientorganizations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(organization_id, name)
      )
    `);

    // Referral Sources
    await pool.query(`
      CREATE TABLE IF NOT EXISTS referralsources (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(organization_id, name)
      )
    `);

    // services (Session Types)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS services (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        category TEXT DEFAULT 'General',
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Add dynamic fields for Unified Session Types
    try {
      await pool.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS base_price NUMERIC DEFAULT 0;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS min_duration INTEGER DEFAULT 30;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS max_duration INTEGER DEFAULT 120;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS is_universal BOOLEAN DEFAULT TRUE;`);
    } catch (e) {}

    // Backwards compatibility for 'sessiontypes' name
    try {
        await pool.query('DROP VIEW IF EXISTS sessiontypes CASCADE');
        await pool.query('CREATE VIEW sessiontypes AS SELECT * FROM services');
    } catch (e) {}

    // packages (Header)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS packages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT,
        price NUMERIC NOT NULL DEFAULT 0,
        category TEXT DEFAULT 'Others',
        tax_amount NUMERIC NOT NULL DEFAULT 0,
        deleted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(organization_id, name)
      )
    `);

    // Safely add missing columns to packages
    try {
        await pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'Others';`);
    } catch (e) {}
    try {
        await pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS tax_amount NUMERIC NOT NULL DEFAULT 0;`);
    } catch (e) {}

    // Backwards compatibility for 'servicepackages' name
    try {
        await pool.query('DROP VIEW IF EXISTS servicepackages CASCADE');
        await pool.query('CREATE VIEW servicepackages AS SELECT * FROM packages');
    } catch (e) {}

    // Package services (Mapping sessions to packages)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS packageservices (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        package_id UUID NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
        service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
        sessions_included INTEGER NOT NULL DEFAULT 1
      )
    `);

    // Repair broken constraints from previous migrations
    try {
        await pool.query('ALTER TABLE packageservices DROP CONSTRAINT IF EXISTS packageservices_package_id_fkey');
        await pool.query('ALTER TABLE packageservices ADD CONSTRAINT packageservices_package_id_fkey FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE CASCADE');
    } catch (e) {}

    try {
        await pool.query('ALTER TABLE cliententitlements DROP CONSTRAINT IF EXISTS cliententitlements_package_id_fkey');
        await pool.query('ALTER TABLE cliententitlements ADD CONSTRAINT cliententitlements_package_id_fkey FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE SET NULL');
    } catch (e) {}

    // Client Entitlements
    await pool.query(`
      CREATE TABLE IF NOT EXISTS cliententitlements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        invoice_id UUID,
        package_id UUID REFERENCES packages(id) ON DELETE SET NULL,
        service_id UUID REFERENCES services(id) ON DELETE SET NULL,
        service_type TEXT NOT NULL,
        granted_sessions INTEGER NOT NULL,
        sessions_used INTEGER DEFAULT 0,
        status TEXT DEFAULT 'active',
        bill_item_id UUID,
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to cliententitlements
    const entCols = [
        ['service_id', 'UUID'],
        ['bill_item_id', 'UUID'],
        ['notes', 'TEXT']
    ];
    for (const [col, type] of entCols) {
        try {
            await pool.query(`ALTER TABLE cliententitlements ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }

    // Sessions (Unified Appointments)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS Sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        therapist_id UUID REFERENCES profiles(id) ON DELETE SET NULL,
        scientist_id UUID REFERENCES profiles(id) ON DELETE SET NULL,
        entitlement_id UUID REFERENCES cliententitlements(id) ON DELETE SET NULL,
        service_id UUID REFERENCES services(id) ON DELETE SET NULL,
        service_type TEXT NOT NULL,
        session_mode TEXT DEFAULT 'Individual',
        scheduled_start TIMESTAMPTZ NOT NULL,
        scheduled_end TIMESTAMPTZ NOT NULL,
        actual_start TIMESTAMPTZ,
        actual_end TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'Planned',
        cancellation_reason TEXT,
        is_unentitled BOOLEAN DEFAULT false,
        preference_type TEXT DEFAULT 'Strict',
        is_flexible_routing BOOLEAN DEFAULT false,
        created_by UUID REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to Sessions
    const sessionCols = [
        ['scientist_id', 'UUID'],
        ['service_id', 'UUID'],
        ['preference_type', "TEXT DEFAULT 'Strict'"],
        ['is_flexible_routing', 'BOOLEAN DEFAULT false'],
        ['group_name', 'TEXT'],
        ['session_location', 'TEXT'],
        ['session_notes', 'TEXT'],
        ['attachments', "JSONB DEFAULT '[]'::jsonb"],
        ['session_type_id', 'UUID REFERENCES services(id) ON DELETE SET NULL'],
        ['rescheduled_from_session_id', 'UUID REFERENCES Sessions(id) ON DELETE SET NULL'],
        ['rescheduled_to_session_id', 'UUID REFERENCES Sessions(id) ON DELETE SET NULL'],
        ['is_guest', 'BOOLEAN DEFAULT false'],
        ['guest_name', 'TEXT'],
        ['guest_contact', 'TEXT'],
        ['source_console', 'TEXT']
    ];
    for (const [col, type] of sessionCols) {
        try {
            await pool.query(`ALTER TABLE Sessions ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }

    try {
        await pool.query(`ALTER TABLE Sessions ALTER COLUMN client_id DROP NOT NULL;`);
    } catch (e) {}

    // Ensure sessions status CHECK constraint allows all statuses including 'IN_PROGRESS', 'In Progress', 'SCHEDULED', 'Reassigned', 'Waitlisted', and 'Deleted'
    try {
        await pool.query(`ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_status_check;`);
        await pool.query(`ALTER TABLE sessions ADD CONSTRAINT sessions_status_check CHECK (status IN ('Planned', 'Completed', 'Missed', 'Rescheduled', 'Cancelled', 'Checked In', 'Waitlisted', 'Reassigned', 'IN_PROGRESS', 'In Progress', 'SCHEDULED', 'Deleted', 'DELETED'));`);
    } catch (e) {
        console.warn('Could not update sessions_status_check constraint:', e.message);
    }

    // Audit logs table for tracking lineage and operational logs
    await pool.query(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        entity_type TEXT NOT NULL,
        entity_id UUID NOT NULL,
        action TEXT NOT NULL,
        performed_by UUID REFERENCES users(id) ON DELETE SET NULL,
        details JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Clinical - Injuries
    await pool.query(`
      CREATE TABLE IF NOT EXISTS Injuries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        diagnosis TEXT NOT NULL,
        injury_type TEXT NOT NULL,
        region TEXT NOT NULL,
        injury_date TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        status TEXT NOT NULL DEFAULT 'Active', -- 'Active', 'Rehab', 'RTP', 'Resolved'
        side TEXT, -- 'Left', 'Right', 'Bilateral'
        onset TEXT, -- 'Acute', 'Gradual'
        mechanism TEXT,
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Clinical - Rehab Progress
    await pool.query(`
      CREATE TABLE IF NOT EXISTS rehab_progress (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        injury_id UUID NOT NULL REFERENCES Injuries(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        notes TEXT,
        metrics JSONB DEFAULT '{}',
        recorded_by UUID REFERENCES profiles(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Physio Session Details
    await pool.query(`
      CREATE TABLE IF NOT EXISTS physiosessiondetails (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID UNIQUE REFERENCES Sessions(id) ON DELETE CASCADE,
        injury_id UUID,
        pain_score INTEGER,
        modality_used TEXT,
        treatment_type TEXT,
        manual_therapy TEXT,
        exercise_given TEXT,
        range_of_motion TEXT,
        strength_progress TEXT,
        clinical_notes TEXT,
        next_plan TEXT,
        soreness_data JSONB,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to physiosessiondetails
    const physioCols = [
        ['soreness_data', 'JSONB'],
        ['injury_id', 'UUID']
    ];
    for (const [col, type] of physioCols) {
        try {
            await pool.query(`ALTER TABLE physiosessiondetails ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }

    // ─── Clinical Case Sheets (Consultation Episodes of Care) ───────────────
    // One case per consultation episode. Sessions can be linked to a case.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_cases (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        case_number TEXT,             -- auto-generated human-readable ID, e.g. CSSH-2026-0001
        status TEXT NOT NULL DEFAULT 'open',   -- 'open' | 'closed'
        chief_complaint TEXT,
        created_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
        closed_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
        closed_at TIMESTAMPTZ,

        -- Section 1 (pre-filled from client profile where possible)
        referral_source TEXT,
        referred_by TEXT,

        -- Section 2: History of Present Illness
        hopi TEXT,
        duration TEXT,
        radiation TEXT,
        onset TEXT,
        migration TEXT,
        character TEXT,
        progression TEXT,
        aggravation TEXT,
        alleviation TEXT,
        associated_features TEXT,
        diurnal_variation TEXT,
        mechanism TEXT,
        aggravating_factors TEXT,
        relieving_factors TEXT,
        previous_treatment TEXT,
        previous_treatment_details TEXT,

        -- Section 3: Past History
        past_medical_history TEXT,
        past_surgical_history TEXT,
        drug_history TEXT,
        family_history TEXT,
        history_dm BOOLEAN DEFAULT false,
        history_htn BOOLEAN DEFAULT false,
        history_cad BOOLEAN DEFAULT false,
        history_cva BOOLEAN DEFAULT false,
        history_ba BOOLEAN DEFAULT false,
        history_tb BOOLEAN DEFAULT false,
        allergies TEXT,
        trauma TEXT,
        hospitalisation TEXT,

        -- Section 4: Training History
        years_of_training INTEGER,
        training_volume TEXT,
        training_type TEXT,
        training_notes TEXT,

        -- Section 5: Menstrual History (female only)
        lmp DATE,
        cycle_regularity TEXT,
        menstrual_notes TEXT,

        -- Section 6: General Examination
        built TEXT,
        nourishment TEXT,
        pallor BOOLEAN DEFAULT false,
        icterus BOOLEAN DEFAULT false,
        cyanosis BOOLEAN DEFAULT false,
        clubbing BOOLEAN DEFAULT false,
        lymphadenopathy BOOLEAN DEFAULT false,
        edema BOOLEAN DEFAULT false,
        beighton_score INTEGER,
        temperature TEXT,
        pulse_rate INTEGER,
        bp TEXT,
        spo2 DECIMAL(5,2),
        respiratory_rate INTEGER,
        height DECIMAL(6,2),
        weight DECIMAL(6,2),
        bmi DECIMAL(5,2),

        -- Section 7: Regional / Local Examination
        inspection_notes TEXT,
        palpation_notes TEXT,
        range_of_motion_notes TEXT,
        special_tests JSONB DEFAULT '[]',

        -- Section 8: Neurovascular Status
        neurovascular_notes TEXT,
        dermatome_notes TEXT,
        myotome_notes TEXT,
        reflexes_notes TEXT,

        -- Section 9: Pain Map
        pain_map JSONB DEFAULT '{}',
        pain_score INTEGER,

        -- Section 10: Provisional Diagnosis
        body_region TEXT,
        injury_type TEXT,
        severity TEXT DEFAULT 'Moderate',
        provisional_diagnosis TEXT,
        icd_code TEXT,

        -- Section 11: Investigations
        investigations JSONB DEFAULT '[]',

        -- Section 12: Final Diagnosis
        final_diagnosis TEXT,

        -- Section 13: Management Plan
        short_term_goals TEXT,
        long_term_goals TEXT,
        treatment_plan TEXT,
        home_exercise_program TEXT,
        advice TEXT,

        -- Section 14: Additional Notes / Remarks
        additional_notes TEXT,

        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Add case_id to sessions table (links a session to a case episode)
    try {
        await pool.query(`ALTER TABLE sessions ADD COLUMN case_id UUID REFERENCES client_cases(id) ON DELETE SET NULL;`);
    } catch (e) {}

    // Add cascading diagnosis columns to client_cases if not exists
    try {
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS body_region TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS injury_type TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS severity TEXT DEFAULT 'Moderate';`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS diagnosis_notes TEXT;`);
    } catch (e) {}
 
    // Add HOPI detailed columns to client_cases if not exists
    try {
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS duration TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS radiation TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS migration TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS character TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS progression TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS aggravation TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS alleviation TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS associated_features TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS diurnal_variation TEXT;`);
    } catch (e) {}

    // Add Past History columns to client_cases if not exists
    try {
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS history_dm BOOLEAN DEFAULT false;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS history_htn BOOLEAN DEFAULT false;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS history_cad BOOLEAN DEFAULT false;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS history_cva BOOLEAN DEFAULT false;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS history_ba BOOLEAN DEFAULT false;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS history_tb BOOLEAN DEFAULT false;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS allergies TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS trauma TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS hospitalisation TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS last_checkup_date TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS current_medication TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS history_other BOOLEAN DEFAULT false;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS history_other_details TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS illness_durations JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS training_history JSONB DEFAULT '[]'::jsonb;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS age_of_menarche TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS age_of_menopause TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS side_of_body TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS injury_nature TEXT;`);
        await pool.query(`ALTER TABLE client_cases ADD COLUMN IF NOT EXISTS etiology TEXT;`);
    } catch (e) {}

    // Create case_number sequence if not exists
    try {
        await pool.query(`CREATE SEQUENCE IF NOT EXISTS client_cases_seq START 1;`);
    } catch (e) {}

    // Consultant Availability
    await pool.query(`
      CREATE TABLE IF NOT EXISTS consultantavailability (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        consultant_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        day_of_week INTEGER NOT NULL, -- 0-6
        start_time TIME NOT NULL,
        end_time TIME NOT NULL,
        slot_duration_interval INTEGER DEFAULT 30,
        buffer_time INTEGER DEFAULT 0,
        UNIQUE(consultant_id, day_of_week)
      )
    `);

    // Consultant Services Mapping
    await pool.query(`
      CREATE TABLE IF NOT EXISTS consultant_services (
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        consultant_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
        PRIMARY KEY (consultant_id, service_id)
      )
    `);

    // Safely add missing columns to consultantavailability
    const availCols = [
        ['organization_id', 'UUID'],
        ['slot_duration_interval', 'INTEGER DEFAULT 30'],
        ['buffer_time', 'INTEGER DEFAULT 0']
    ];
    for (const [col, type] of availCols) {
        try {
            await pool.query(`ALTER TABLE consultantavailability ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }

    // Availability Exceptions (Leaves/Blocks)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS availabilityexceptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        consultant_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        exception_date DATE NOT NULL,
        start_time TIME,
        end_time TIME,
        is_blocked BOOLEAN DEFAULT true,
        reason TEXT
      )
    `);

    // waitlist
    await pool.query(`
      CREATE TABLE IF NOT EXISTS waitlist (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        therapist_id UUID REFERENCES profiles(id) ON DELETE SET NULL,
        service_id UUID REFERENCES services(id) ON DELETE SET NULL,
        preferred_date DATE NOT NULL,
        preferred_time_slot TEXT,
        preference_type TEXT,
        status TEXT DEFAULT 'Waiting',
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // subscriptions
    await pool.query(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        package_id UUID NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Past Due', 'Suspended', 'Cancelled')),
        current_period_start DATE NOT NULL DEFAULT CURRENT_DATE,
        current_period_end DATE,
        billing_cycle TEXT NOT NULL,
        auto_pay BOOLEAN DEFAULT false,
        next_billing_date DATE,
        grace_period_end DATE,
        cancel_at_period_end BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to subscriptions
    const subCols = [
        ['dunning_step', 'INTEGER DEFAULT 0'],
        ['last_dunning_at', 'TIMESTAMPTZ'],
        ['last_billing_date', 'DATE']
    ];
    for (const [col, type] of subCols) {
        try {
            await pool.query(`ALTER TABLE subscriptions ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }

    // subscription_logs
    await pool.query(`
      CREATE TABLE IF NOT EXISTS subscription_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        subscription_id UUID NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        event TEXT NOT NULL,
        details JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // bills
    await pool.query(`
      CREATE TABLE IF NOT EXISTS bills (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        package_id UUID REFERENCES packages(id) ON DELETE SET NULL,
        amount NUMERIC NOT NULL DEFAULT 0,
        discount NUMERIC DEFAULT 0,
        tax_amount NUMERIC DEFAULT 0,
        total NUMERIC NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'unpaid',
        referral_source_id UUID,
        notes TEXT,
        include_notes_in_invoice BOOLEAN DEFAULT false,
        discount_authorized_by TEXT,
        billed_by_id UUID REFERENCES users(id),
        billed_by_name TEXT,
        billing_staff_name TEXT,
        transaction_id TEXT,
        payment_method TEXT,
        date DATE DEFAULT CURRENT_DATE,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        deleted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to bills
    const billCols = [
        ['amount', 'NUMERIC DEFAULT 0'],
        ['discount', 'NUMERIC DEFAULT 0'],
        ['tax_amount', 'NUMERIC DEFAULT 0'],
        ['referral_source_id', 'UUID'],
        ['include_notes_in_invoice', 'BOOLEAN DEFAULT false'],
        ['discount_authorized_by', 'TEXT'],
        ['billed_by_id', 'UUID'],
        ['billed_by_name', 'TEXT'],
        ['billing_staff_name', 'TEXT'],
        ['updated_at', 'TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP'],
        ['subscription_id', 'UUID REFERENCES subscriptions(id) ON DELETE SET NULL'],
        ['due_date', 'DATE'],
        ['package_id', 'UUID REFERENCES packages(id) ON DELETE SET NULL'],
        ['date', 'DATE DEFAULT CURRENT_DATE']
    ];
    for (const [col, type] of billCols) {
        try {
            await pool.query(`ALTER TABLE bills ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }

    // Bill Items
    await pool.query(`
      CREATE TABLE IF NOT EXISTS billitems (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        bill_id UUID NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
        package_id UUID,
        amount NUMERIC NOT NULL DEFAULT 0,
        discount NUMERIC DEFAULT 0,
        tax_amount NUMERIC DEFAULT 0,
        total NUMERIC NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    try {
        await pool.query(`ALTER TABLE billitems ADD COLUMN IF NOT EXISTS tax_amount NUMERIC DEFAULT 0;`);
    } catch (e) {}

    // Bill Payments
    await pool.query(`
      CREATE TABLE IF NOT EXISTS billpayments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        bill_id UUID NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
        client_id UUID REFERENCES clients(id) ON DELETE CASCADE,
        amount NUMERIC NOT NULL,
        payment_method TEXT,
        transaction_id TEXT,
        recorded_by UUID,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to billpayments
    const payCols = [
        ['organization_id', 'UUID'],
        ['client_id', 'UUID'],
        ['transaction_id', 'TEXT'],
        ['recorded_by', 'UUID']
    ];
    for (const [col, type] of payCols) {
        try {
            await pool.query(`ALTER TABLE billpayments ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }

    // refunds
    await pool.query(`
      CREATE TABLE IF NOT EXISTS refunds (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        bill_id UUID REFERENCES bills(id) ON DELETE CASCADE,
        amount NUMERIC NOT NULL,
        refund_mode TEXT,
        transaction_id TEXT,
        refund_proof_url TEXT,
        reason TEXT,
        notes TEXT,
        status TEXT DEFAULT 'pending',
        is_override BOOLEAN DEFAULT false,
        authorized_by TEXT,
        is_entitlement_reversed BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to refunds
    const refundCols = [
        ['refund_mode', 'TEXT'],
        ['transaction_id', 'TEXT'],
        ['refund_proof_url', 'TEXT'],
        ['notes', 'TEXT'],
        ['is_override', 'BOOLEAN DEFAULT false'],
        ['authorized_by', 'TEXT'],
        ['is_entitlement_reversed', 'BOOLEAN DEFAULT false']
    ];
    for (const [col, type] of refundCols) {
        try {
            await pool.query(`ALTER TABLE refunds ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }

    // HR Attendance Logs
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hrattendancelogs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        profile_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        latitude NUMERIC,
        longitude NUMERIC,
        distance_from_center NUMERIC,
        is_within_geofence BOOLEAN DEFAULT true,
        metadata JSONB,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to hrattendancelogs
    const hrLogCols = [
        ['profile_id', 'UUID'],
        ['type', 'TEXT'],
        ['latitude', 'NUMERIC'],
        ['longitude', 'NUMERIC'],
        ['distance_from_center', 'NUMERIC'],
        ['is_within_geofence', 'BOOLEAN DEFAULT true'],
        ['metadata', 'JSONB'],
        ['remark', 'TEXT']   // stores auto-checkout notes
    ];
    for (const [col, type] of hrLogCols) {
        try {
            await pool.query(`ALTER TABLE hrattendancelogs ADD COLUMN ${col} ${type};`);
        } catch (e) {}
    }


    // User App Activity Tracker (pings for active application usage)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_app_activity (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        date DATE NOT NULL DEFAULT CURRENT_DATE,
        active_seconds INT NOT NULL DEFAULT 0,
        last_ping TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT unique_user_date UNIQUE(user_id, date)
      );
    `);

    // Automated Activity Tracker Email Report Settings
    await pool.query(`
      CREATE TABLE IF NOT EXISTS activity_tracker_automation (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        is_enabled BOOLEAN DEFAULT false,
        recipient_emails TEXT NOT NULL DEFAULT '',
        scheduled_time TEXT NOT NULL DEFAULT '18:00',
        last_sent_date DATE,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // HR Leaves
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hrleaves (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        employee_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        leave_type TEXT NOT NULL,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        reason TEXT,
        status TEXT DEFAULT 'Requested',
        approved_by UUID REFERENCES profiles(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // HR Leave Balances / Quotas per Employee
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hr_leave_balances (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        employee_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        casual_leave INT DEFAULT 12,
        sick_leave INT DEFAULT 4,
        paid_leave INT DEFAULT 0,
        emergency_leave INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT unique_org_employee_leave_balance UNIQUE (organization_id, employee_id)
      )
    `);


    // HR Jobs (Positions)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hr_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT,
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // HR Employees (Detailed Profile)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hr_employees (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        profile_id UUID NOT NULL UNIQUE REFERENCES profiles(id) ON DELETE CASCADE,
        job_id UUID REFERENCES hr_jobs(id) ON DELETE SET NULL,
        date_of_joining DATE,
        employment_type TEXT,
        bank_name TEXT,
        bank_account_no TEXT,
        ifsc_code TEXT,
        emergency_contact_name TEXT,
        emergency_contact_phone TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Emergency Alerts
    await pool.query(`
      CREATE TABLE IF NOT EXISTS emergency_alerts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        staff_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        status TEXT DEFAULT 'unresolved',
        reason TEXT,
        latitude NUMERIC,
        longitude NUMERIC,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        admin_decision TEXT,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // --- AMS Training & Logging ---

    // exercises
    await pool.query(`
      CREATE TABLE IF NOT EXISTS exercises (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT,
        category TEXT,
        equipment_type TEXT,
        difficulty_level TEXT,
        muscle_groups TEXT[],
        body_region TEXT,
        equipment_required TEXT,
        instructions TEXT,
        video_url TEXT,
        is_rehabilitation BOOLEAN DEFAULT false,
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(organization_id, name)
      )
    `);

    // Safely add missing columns to exercises
    try {
      await pool.query(`ALTER TABLE exercises ALTER COLUMN organization_id DROP NOT NULL;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN description TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN equipment_type TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN difficulty_level TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN muscle_groups TEXT[];`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN body_region TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN equipment_required TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN instructions TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN video_url TEXT;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN is_rehabilitation BOOLEAN DEFAULT false;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN is_active BOOLEAN DEFAULT true;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE exercises ADD COLUMN updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;`);
    } catch (e) {}

    // Training Programs
    await pool.query(`
      CREATE TABLE IF NOT EXISTS trainingprograms (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT,
        scientist_id UUID REFERENCES profiles(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Workout Days
    await pool.query(`
      CREATE TABLE IF NOT EXISTS workoutdays (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        program_id UUID NOT NULL REFERENCES trainingprograms(id) ON DELETE CASCADE,
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        display_order INTEGER NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Workout Items
    await pool.query(`
      CREATE TABLE IF NOT EXISTS workoutitems (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workout_day_id UUID NOT NULL REFERENCES workoutdays(id) ON DELETE CASCADE,
        item_type TEXT NOT NULL, -- 'lift', 'saqc', 'circuit'
        display_order INTEGER NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Lift Items
    await pool.query(`
      CREATE TABLE IF NOT EXISTS liftitems (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        workout_item_id UUID NOT NULL REFERENCES workoutitems(id) ON DELETE CASCADE,
        exercise_id UUID NOT NULL REFERENCES exercises(id) ON DELETE CASCADE,
        sets INTEGER NOT NULL DEFAULT 1,
        reps TEXT,
        load_type TEXT DEFAULT 'kg', -- 'kg', 'percentage'
        load_value NUMERIC,
        tempo TEXT,
        rest_time_secs INTEGER,
        additional_info TEXT,
        workout_grouping TEXT
      )
    `);

    // Athlete Workout Completions
    await pool.query(`
      CREATE TABLE IF NOT EXISTS athlete_workout_completions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        athlete_id UUID REFERENCES users(id) ON DELETE CASCADE,
        workout_day_id UUID REFERENCES workoutdays(id) ON DELETE SET NULL,
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        completed_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        overall_notes TEXT,
        completion_status TEXT DEFAULT 'completed',
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Athlete Item Logs
    await pool.query(`
      CREATE TABLE IF NOT EXISTS athlete_item_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        workout_item_id UUID NOT NULL REFERENCES workoutitems(id) ON DELETE CASCADE,
        athlete_id UUID REFERENCES users(id) ON DELETE CASCADE,
        logged_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        sets_completed JSONB, -- [{load: 100, reps: 10}]
        rpe INTEGER,
        notes TEXT,
        skipped BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Performance Assessments
    await pool.query(`
      CREATE TABLE IF NOT EXISTS performance_assessments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        athlete_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        test_name TEXT NOT NULL,
        metrics JSONB NOT NULL DEFAULT '{}',
        recorded_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to performance_assessments
    try {
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES organizations(id) ON DELETE CASCADE;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS assessor_id UUID REFERENCES users(id) ON DELETE SET NULL;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS protocol_id UUID;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS assessment_date DATE DEFAULT CURRENT_DATE;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS batch_or_squad TEXT;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS needs_analysis JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS anthropometrics JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS fms_data JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS stability_data JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS power_speed_data JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS agility_data JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS endurance_data JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS anaerobic_data JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS aerobic_data JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS biomotor_ratings JSONB DEFAULT '{}'::jsonb;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS corrective_plan TEXT;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS plan_of_action TEXT;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS overall_impression TEXT;`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'completed';`);
        await pool.query(`ALTER TABLE performance_assessments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;`);
        await pool.query(`ALTER TABLE performance_assessments ALTER COLUMN category DROP NOT NULL;`);
        await pool.query(`ALTER TABLE performance_assessments ALTER COLUMN test_name DROP NOT NULL;`);
        await pool.query(`ALTER TABLE performance_assessments ALTER COLUMN metrics DROP NOT NULL;`);

        await pool.query(`
          CREATE TABLE IF NOT EXISTS performance_protocols (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            org_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
            sport_name TEXT NOT NULL,
            template_name TEXT NOT NULL,
            slug TEXT NOT NULL,
            sections_config JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT uq_performance_protocols_slug UNIQUE (slug)
          );
        `);
    } catch (e) {
      console.error('[DB] Error running performance migration in db.js:', e.message);
    }

    // Max PR Records
    await pool.query(`
      CREATE TABLE IF NOT EXISTS max_pr_records (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        athlete_id UUID REFERENCES users(id) ON DELETE CASCADE,
        exercise_id UUID REFERENCES exercises(id) ON DELETE CASCADE,
        value NUMERIC NOT NULL,
        is_current BOOLEAN DEFAULT true,
        recorded_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Injury Master Data
    await pool.query(`
      CREATE TABLE IF NOT EXISTS injury_master_data (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        region TEXT NOT NULL,
        injury_type TEXT NOT NULL,
        diagnosis TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely migrate existing injury_master_data table
    try {
        await pool.query(`ALTER TABLE injury_master_data ALTER COLUMN organization_id DROP NOT NULL;`);
    } catch (e) {}
    try {
        await pool.query(`ALTER TABLE injury_master_data DROP CONSTRAINT IF EXISTS injury_master_data_organization_id_region_injury_type_diagn_key;`);
    } catch (e) {}
    try {
        await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS injury_master_data_global_unique_idx ON injury_master_data (region, injury_type, diagnosis) WHERE organization_id IS NULL;`);
    } catch (e) {}
    try {
        await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS injury_master_data_org_unique_idx ON injury_master_data (organization_id, region, injury_type, diagnosis) WHERE organization_id IS NOT NULL;`);
    } catch (e) {}

    // Seed global injuries
    try {
        const checkRes = await pool.query('SELECT COUNT(*) FROM injury_master_data WHERE organization_id IS NULL');
        const count = parseInt(checkRes.rows[0].count, 10);
        if (count === 0) {
            const excelPath = path.join(__dirname, '../default_injuries.xlsx');
            let seededFromExcel = false;
            
            try {
                await fs.access(excelPath);
                console.log('[DB] Found default_injuries.xlsx. Seeding global injury master data from Excel...');
                
                const fileBuffer = await fs.readFile(excelPath);
                const workbook = XLSX.read(fileBuffer, { type: 'buffer' });
                const sheetName = workbook.SheetNames[0];
                const worksheet = workbook.Sheets[sheetName];
                const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1, blankrows: false });

                if (rows.length > 1 && rows[0][0] === 'Region' && rows[0][1] === 'Injury Type' && rows[0][2] === 'Diagnosis') {
                    await pool.query('BEGIN');
                    let insertedCount = 0;
                    for (let i = 1; i < rows.length; i++) {
                        const row = rows[i];
                        if (!row || row.length === 0) continue;
                        
                        let region = row[0]?.toString().replace(/\u00a0/g, ' ').trim();
                        let injuryType = row[1]?.toString().replace(/\u00a0/g, ' ').trim();
                        let diagnosis = row[2]?.toString().replace(/\u00a0/g, ' ').trim();

                        if (region === 'Medical' && !injuryType) {
                            injuryType = 'Medical Condition';
                        }

                        if (region && injuryType && diagnosis) {
                            // Check uniqueness
                            const check = await pool.query(
                                `SELECT id FROM injury_master_data 
                                 WHERE organization_id IS NULL 
                                   AND region = $1 
                                   AND injury_type = $2 
                                   AND diagnosis = $3`,
                                [region, injuryType, diagnosis]
                            );
                            
                            if (check.rows.length === 0) {
                                await pool.query(
                                    `INSERT INTO injury_master_data (organization_id, region, injury_type, diagnosis) 
                                     VALUES (NULL, $1, $2, $3)`,
                                    [region, injuryType, diagnosis]
                                );
                                insertedCount++;
                            }
                        }
                    }
                    await pool.query('COMMIT');
                    console.log(`[DB] Global injury master data seeded successfully from Excel (${insertedCount} records).`);
                    seededFromExcel = true;
                }
            } catch (excelErr) {
                console.log('[DB] Could not seed from default_injuries.xlsx, falling back to SQL seed:', excelErr.message);
            }

            if (!seededFromExcel) {
                console.log('[DB] Seeding global injury master data from SQL seed...');
                const seedPath = path.join(__dirname, '../supabase/seed_global_injuries.sql');
                let sql = await fs.readFile(seedPath, 'utf8');
                sql = sql.replace('DELETE FROM public.injury_master_data;', 'DELETE FROM public.injury_master_data WHERE organization_id IS NULL;');
                await pool.query(sql);
                console.log('[DB] Global injury master data seeded successfully from SQL seed.');
            }
        }
    } catch (err) {
        console.error('[DB] Error seeding global injury master data:', err);
    }

    // Seed global exercises
    try {
        const checkRes = await pool.query('SELECT COUNT(*) FROM exercises WHERE organization_id IS NULL');
        const count = parseInt(checkRes.rows[0].count, 10);
        if (count === 0) {
            console.log('[DB] Seeding global exercise library...');
            const seedPath = path.join(__dirname, '../supabase/seed_exercises.sql');
            let sql = await fs.readFile(seedPath, 'utf8');
            sql = sql.replace(/DO\s+\$\s*BEGIN/i, '');
            sql = sql.replace(/END\s+\$\$;/i, '');
            sql = sql.replace(/RAISE\s+NOTICE\s+['"].*?['"]\s*;/gi, '');
            await pool.query(sql);
            console.log('[DB] Global exercise library seeded successfully.');
        }
    } catch (err) {
        console.error('[DB] Error seeding global exercise library:', err);
    }

    // Questionnaires (Templates)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS questionnaires (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        classification TEXT DEFAULT 'performance',
        questions JSONB NOT NULL DEFAULT '[]',
        created_by UUID REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Batches & Batch Members
    await pool.query(`
      CREATE TABLE IF NOT EXISTS batches (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        created_by UUID,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS batch_members (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID REFERENCES batches(id) ON DELETE CASCADE,
        athlete_id UUID NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(batch_id, athlete_id)
      )
    `);

    // Program Assignments
    await pool.query(`
      CREATE TABLE IF NOT EXISTS program_assignments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        athlete_id UUID REFERENCES users(id) ON DELETE CASCADE,
        program_id UUID NOT NULL REFERENCES trainingprograms(id) ON DELETE CASCADE,
        batch_id UUID REFERENCES batches(id) ON DELETE CASCADE,
        start_date DATE NOT NULL,
        status TEXT DEFAULT 'active',
        organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Bulk Assignments (Questionnaire Distribution)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS bulk_assignments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        questionnaire_id UUID NOT NULL,
        specialist_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        total_clients INTEGER NOT NULL DEFAULT 0,
        responded_count INTEGER NOT NULL DEFAULT 0,
        status TEXT DEFAULT 'active',
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Recurring Questionnaires
    await pool.query(`
      CREATE TABLE IF NOT EXISTS recurring_questionnaires (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        questionnaire_id UUID NOT NULL REFERENCES questionnaires(id) ON DELETE CASCADE,
        specialist_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        client_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
        recurrence_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        next_run TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_run TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Wellness Logs
    await pool.query(`
      CREATE TABLE IF NOT EXISTS wellness_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        athlete_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        sleep_score INTEGER,
        stress_level INTEGER,
        soreness_level INTEGER,
        fatigue_level INTEGER,
        soreness_data JSONB,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Form Responses
    await pool.query(`
      CREATE TABLE IF NOT EXISTS form_responses (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        form_id UUID NOT NULL,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        specialist_id UUID REFERENCES profiles(id) ON DELETE SET NULL,
        bulk_assignment_id UUID REFERENCES bulk_assignments(id) ON DELETE SET NULL,
        status TEXT DEFAULT 'pending',
        response_data JSONB,
        clinical_interpretation TEXT,
        submitted_at TIMESTAMPTZ,
        public_token TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add public_token to form_responses if not exists
    try {
      await pool.query(`ALTER TABLE form_responses ADD COLUMN IF NOT EXISTS public_token TEXT;`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_form_responses_public_token ON form_responses(public_token);`);
    } catch (e) {}

    // Notifications
    await pool.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        type TEXT DEFAULT 'info',
        target_role TEXT,
        target_user_id UUID,
        is_broadcast BOOLEAN DEFAULT false,
        priority TEXT DEFAULT 'normal',
        created_by UUID REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to notifications
    try {
      await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'in_app';`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS action_payload JSONB DEFAULT '{}'::jsonb;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS action_status TEXT DEFAULT 'pending';`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS is_vip BOOLEAN DEFAULT false;`);
    } catch (e) {}
    try {
      await pool.query(`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS sender_id UUID REFERENCES profiles(id) ON DELETE SET NULL;`);
    } catch (e) {}

    // PostgreSQL Trigger for notification updates
    await pool.query(`
      CREATE OR REPLACE FUNCTION notify_system_notification()
      RETURNS TRIGGER AS $$
      BEGIN
        PERFORM pg_notify('system_notifications', row_to_json(NEW)::text);
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);

    await pool.query(`
      DROP TRIGGER IF EXISTS trigger_system_notification ON notifications;
    `);
    await pool.query(`
      CREATE TRIGGER trigger_system_notification
      AFTER INSERT OR UPDATE ON notifications
      FOR EACH ROW
      EXECUTE FUNCTION notify_system_notification();
    `);

    // Clean up any historical pending signup approval notifications for deleted or inactive users
    try {
      await pool.query(`
        UPDATE notifications 
        SET action_status = 'rejected'
        WHERE category = 'direct_action' 
          AND action_status = 'pending' 
          AND (
            action_payload->>'userId' IN (SELECT id::text FROM profiles WHERE deleted_at IS NOT NULL OR is_active = false)
            OR action_payload->>'staffId' IN (SELECT id::text FROM profiles WHERE deleted_at IS NOT NULL OR is_active = false)
          )
      `);
    } catch (e) {
      console.warn('Could not clean up pending notifications for inactive users:', e.message);
    }

    // Scientific Resources
    await pool.query(`
      CREATE TABLE IF NOT EXISTS scientific_resources (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        athlete_id UUID REFERENCES clients(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        type TEXT NOT NULL, -- 'Video', 'Article', 'Document', 'Guide'
        description TEXT,
        url TEXT NOT NULL,
        thumbnail_url TEXT,
        tags TEXT[],
        is_public BOOLEAN DEFAULT false,
        created_by UUID REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Client Groups
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_groups (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT,
        created_by UUID REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(organization_id, name)
      )
    `);

    // Client Group Members
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_group_members (
        group_id UUID NOT NULL REFERENCES client_groups(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        added_by UUID REFERENCES users(id),
        added_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (group_id, client_id)
      )
    `);

    // Group Attendance
    await pool.query(`
      CREATE TABLE IF NOT EXISTS group_attendance (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID NOT NULL REFERENCES Sessions(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        attendance_status TEXT NOT NULL DEFAULT 'Present', -- 'Present', 'Absent', 'Excused'
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(session_id, client_id)
      )
    `);

    // Notification Reads
    await pool.query(`
      CREATE TABLE IF NOT EXISTS notification_reads (
        notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        read_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (notification_id, user_id)
      )
    `);

    // Organization Notification Settings
    await pool.query(`
      CREATE TABLE IF NOT EXISTS organization_notification_settings (
        organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
        enable_email_notifications BOOLEAN DEFAULT true,
        enable_in_app_notifications BOOLEAN DEFAULT true,
        notify_signup_approval BOOLEAN DEFAULT true,
        notify_questionnaire_assigned BOOLEAN DEFAULT true,
        notify_questionnaire_completed BOOLEAN DEFAULT true,
        notify_emergency_leave BOOLEAN DEFAULT true,
        notify_outstanding_balance BOOLEAN DEFAULT true,
        enable_eod_session_reminder BOOLEAN DEFAULT true,
        eod_reminder_time VARCHAR(10) DEFAULT '19:00',
        eod_reminder_channels JSONB DEFAULT '{"email": true, "teamcomms": true}',
        eod_reminder_scope JSONB DEFAULT '{"require_status_update": true, "require_notes": true}',
        eod_reminder_roles TEXT[] DEFAULT ARRAY['physiotherapist', 'consultant', 'sports_scientist', 'sports_physician', 'coach'],
        eod_last_run_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Safely add missing columns to organization_notification_settings if table pre-existed
    await pool.query(`
      ALTER TABLE organization_notification_settings ADD COLUMN IF NOT EXISTS enable_eod_session_reminder BOOLEAN DEFAULT true;
      ALTER TABLE organization_notification_settings ADD COLUMN IF NOT EXISTS eod_reminder_time VARCHAR(10) DEFAULT '19:00';
      ALTER TABLE organization_notification_settings ADD COLUMN IF NOT EXISTS eod_reminder_channels JSONB DEFAULT '{"email": true, "teamcomms": true}';
      ALTER TABLE organization_notification_settings ADD COLUMN IF NOT EXISTS eod_reminder_scope JSONB DEFAULT '{"require_status_update": true, "require_notes": true}';
      ALTER TABLE organization_notification_settings ADD COLUMN IF NOT EXISTS eod_reminder_roles TEXT[] DEFAULT ARRAY['physiotherapist', 'consultant', 'sports_scientist', 'sports_physician', 'coach'];
      ALTER TABLE organization_notification_settings ADD COLUMN IF NOT EXISTS eod_last_run_at TIMESTAMPTZ;
    `);

    // Report Templates
    await pool.query(`
      CREATE TABLE IF NOT EXISTS report_templates (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        description TEXT,
        created_by UUID REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );

      -- Web Push Subscriptions (TeamComms & system alerts)
      CREATE TABLE IF NOT EXISTS user_push_subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (user_id, endpoint)
      );
      CREATE INDEX IF NOT EXISTS idx_push_subs_user ON user_push_subscriptions(user_id);
    `);

    // Generate UHID Function
    await pool.query(`
      CREATE OR REPLACE FUNCTION generate_uhid_func(p_organization_id UUID)
      RETURNS TEXT
      LANGUAGE plpgsql
      AS $$
      DECLARE
        v_month TEXT;
        v_year TEXT;
        v_year_month TEXT;
        v_serial INT;
        v_prefix TEXT;
        v_uhid TEXT;
        v_max_existing INT;
      BEGIN
        v_month := LPAD(EXTRACT(MONTH FROM now())::TEXT, 2, '0');
        v_year := LPAD((EXTRACT(YEAR FROM now())::INT % 100)::TEXT, 2, '0');
        v_year_month := v_month || v_year;

        SELECT COALESCE(uhid_prefix, 'CSH') INTO v_prefix FROM organizations WHERE id = p_organization_id;

        -- Find the maximum sequence number already used in the clients table for this month and prefix
        SELECT COALESCE(
          MAX(NULLIF(regexp_replace(uhid, '^' || v_prefix || v_year_month, ''), '')::INT),
          0
        ) INTO v_max_existing
        FROM clients
        WHERE organization_id = p_organization_id
          AND uhid LIKE v_prefix || v_year_month || '%'
          -- Ensure that the suffix after prefix + year_month consists only of digits to prevent casting errors
          AND regexp_replace(uhid, '^' || v_prefix || v_year_month, '') ~ '^[0-9]+$';

        -- Insert or update the sequence tracking. Ensure it is at least v_max_existing + 1
        INSERT INTO uhidsequences (organization_id, year_month, last_serial)
        VALUES (p_organization_id, v_year_month, v_max_existing + 1)
        ON CONFLICT (organization_id, year_month)
        DO UPDATE SET last_serial = GREATEST(uhidsequences.last_serial + 1, v_max_existing + 1)
        RETURNING last_serial INTO v_serial;

        v_uhid := v_prefix || v_year_month || LPAD(v_serial::TEXT, 4, '0');
        RETURN v_uhid;
      END;
      $$;
    `);

    // Create staff_schedules table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS staff_schedules (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        consultant_id UUID NOT NULL UNIQUE REFERENCES profiles(id) ON DELETE CASCADE,
        shift_start TIME NOT NULL DEFAULT '08:00:00',
        shift_end TIME NOT NULL DEFAULT '17:00:00',
        breaks JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Create session_templates table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS session_templates (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        scientist_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        template_name TEXT NOT NULL,
        session_type_id UUID REFERENCES services(id) ON DELETE SET NULL,
        default_duration INTERVAL DEFAULT '1 hour',
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Backwards compatibility for SessionTemplates name
    try {
        await pool.query('DROP TABLE IF EXISTS sessiontemplates CASCADE');
        await pool.query('CREATE OR REPLACE VIEW sessiontemplates AS SELECT * FROM session_templates');
    } catch (e) {}

    // Create external_training_summary table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS external_training_summary (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        external_system TEXT NOT NULL DEFAULT 'TeamBuildr',
        training_date DATE NOT NULL,
        workout_name TEXT,
        duration_minutes INTEGER,
        training_load NUMERIC,
        completion_status TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Create performance index for external_training_summary
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_ext_training_client_date 
      ON external_training_summary(client_id, training_date DESC);
    `);


    // Create excel_diagnostic_reports table for parsed Excel diagnostic data exports
    await pool.query(`
      CREATE TABLE IF NOT EXISTS excel_diagnostic_reports (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_uhid TEXT,
        patient_name TEXT NOT NULL,
        dob DATE,
        test_history JSONB NOT NULL,
        latest_metrics JSONB NOT NULL,
        clinical_interpretation TEXT,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Create client_assessment_reports table for saved interactive reports
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_assessment_reports (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        client_id UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        test_index INTEGER NOT NULL,
        assessment_data JSONB NOT NULL,
        report_texts JSONB NOT NULL,
        pain_data JSONB NOT NULL,
        reassessment_date TEXT,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Knowledge Base Articles & Revisions Tables
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS knowledge_base_articles (
          id TEXT PRIMARY KEY,
          organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          slug TEXT,
          description TEXT,
          content TEXT NOT NULL,
          module_href TEXT,
          tags JSONB DEFAULT '[]'::jsonb,
          sort_order INTEGER DEFAULT 0,
          is_published BOOLEAN DEFAULT FALSE,
          created_by UUID REFERENCES users(id) ON DELETE SET NULL,
          updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS knowledge_base_revisions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          article_id TEXT REFERENCES knowledge_base_articles(id) ON DELETE CASCADE,
          organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
          edited_by UUID REFERENCES users(id) ON DELETE SET NULL,
          editor_name TEXT,
          editor_role TEXT,
          previous_content TEXT,
          new_content TEXT,
          change_summary TEXT,
          is_published_state BOOLEAN,
          created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_kb_articles_cat ON knowledge_base_articles (category, sort_order);
        CREATE INDEX IF NOT EXISTS idx_kb_revisions_art ON knowledge_base_revisions (article_id, created_at DESC);

        ALTER TABLE knowledge_base_articles ADD COLUMN IF NOT EXISTS section_number TEXT;
        ALTER TABLE knowledge_base_articles ADD COLUMN IF NOT EXISTS parent_id TEXT;
      `);
    } catch (kbErr) {
      console.error('[DB] Knowledge Base tables migration error:', kbErr);
    }

    // Seed super admin
    await seedSuperAdmin();
    // Seed default organization
    await seedOrganization();
    // Seed default services for all organizations
    await seedAllOrganizationServices();
    // Seed default knowledge base user guides
    await seedKnowledgeBase(pool);
    console.log('[DB] Run migrations completed.');
  } catch (err) {
    console.error('[DB] Migration error:', err);
    throw err;
  }
}

async function initializeDatabase() {
  const maxRetries = 10;
  const delayMs = 3000;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await pool.query('SELECT 1');
      console.log(`[DB] Successfully connected to database on attempt ${attempt}. Running migrations...`);
      await runMigrations();
      console.log('[DB] Database initialized successfully.');
      return;
    } catch (err) {
      console.error(`[DB] Database connection/initialization attempt ${attempt} failed:`, err.message);
      if (attempt === maxRetries) {
        console.error('[DB] Max retries reached. Database failed to initialize.');
        break;
      }
      console.log(`[DB] Retrying in ${delayMs / 1000} seconds...`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

async function seedSuperAdmin() {
  const adminEmail = (process.env.SUPER_ADMIN_EMAIL || 'admin@ishpo.local').toLowerCase();
  const adminPassword = process.env.SUPER_ADMIN_PASSWORD || '';
  const passwordHash = adminPassword ? await bcrypt.hash(adminPassword, 10) : null;

  const res = await pool.query('SELECT id, password_hash FROM Users WHERE email = $1', [adminEmail]);

  if (res.rows.length === 0) {
    const adminId = crypto.randomUUID();
    await pool.query(
      'INSERT INTO Users (id, email, password_hash, role, is_active) VALUES ($1, $2, $3, $4, true)',
      [adminId, adminEmail, passwordHash, 'super_admin']
    );
    console.log(`[DB] Seeded super admin user with email: ${adminEmail}`);
  } else {
    // Ensure role is super_admin and populate password_hash if missing
    if (!res.rows[0].password_hash && passwordHash) {
      await pool.query('UPDATE Users SET role = $1, password_hash = $2, is_active = true, deleted_at = NULL WHERE email = $3', ['super_admin', passwordHash, adminEmail]);
    } else {
      await pool.query('UPDATE Users SET role = $1, is_active = true, deleted_at = NULL WHERE email = $2', ['super_admin', adminEmail]);
    }
  }
}

async function seedOrganization() {
  if (process.env.DISABLE_DEFAULT_ORG_SEED === 'true') {
    return;
  }
  const defaultOrgName = 'Main Clinic';
  const defaultOrgCode = '123456';
  
  const res = await pool.query('SELECT id FROM Organizations WHERE org_code = $1', [defaultOrgCode]);
  
  if (res.rows.length === 0) {
    await pool.query('INSERT INTO Organizations (name, org_code) VALUES ($1, $2)', [defaultOrgName, defaultOrgCode]);
    console.log(`[DB] Seeded default organization: ${defaultOrgName} with code: ${defaultOrgCode}`);
  }
}

const DEFAULT_ROLE_SERVICES = {
  'sports scientist': [
    'Performance Assessment', 'Device Testing', 'Testing & Training', 'Training', 'Online session',
    'Physiotherapy', 'Studying/Research', 'Video Production/Video shooting/Video Editing',
    'Site Visit/Business Development', 'Meeting', 'Travelling', 'Athlete/Parent Counselling',
    'Initial Consultation', 'Guest Visits(at Center and Outside)', 'Off-site Testing',
    'Off-site Training', 'Group Session', 'Office Work', 'On-Court/On-Field Observations',
    'Report Making', 'Warmup/ cool down', 'Data work', 'Program Design/Program planning and sharing',
    'Match day/ Observation', 'Doctor consultation'
  ],
  'physiotherapist': [
    'Physiotherapy', 'Device Assessment'
  ],
  'sports physician': [
    'Consultation', 'Device Assessment', 'Physiotherapy'
  ],
  'nutritionist': [
    'Consultation'
  ],
  'massage therapist': [
    'Active recovery training'
  ]
};

export async function seedAllOrganizationServices(executor = pool) {
  try {
    const orgsRes = await executor.query(`SELECT id FROM organizations`);
    const orgIds = orgsRes.rows.map(r => r.id);

    const allServices = new Set();
    for (const names of Object.values(DEFAULT_ROLE_SERVICES)) {
      for (const name of names) {
        allServices.add(name);
      }
    }

    for (const orgId of orgIds) {
      for (const serviceName of allServices) {
        const existsRes = await executor.query(
          `SELECT id FROM services WHERE organization_id = $1 AND name = $2`,
          [orgId, serviceName]
        );
        if (existsRes.rows.length === 0) {
          let category = 'General';
          if (serviceName.includes('Assessment') || serviceName.includes('Testing') || serviceName.includes('Diagnostic') || serviceName.includes('Device')) {
            category = 'Diagnostics';
          } else if (serviceName.includes('Training') || serviceName.includes('S&C') || serviceName.includes('Warmup') || serviceName.includes('recovery')) {
            category = 'Training';
          } else if (serviceName.includes('Physiotherapy') || serviceName.includes('Rehab')) {
            category = 'Physiotherapy';
          } else if (serviceName.includes('Consultation') || serviceName.includes('Counselling') || serviceName.includes('Meeting')) {
            category = 'Consultation';
          }

          await executor.query(
            `INSERT INTO services (organization_id, name, category, is_active, base_price, min_duration, max_duration, is_universal)
             VALUES ($1, $2, $3, true, 0, 30, 120, false)`,
            [orgId, serviceName, category]
          );
        }
      }
    }
    console.log('[DB] Seeding default services completed.');
  } catch (error) {
    console.error('[DB] Error seeding organization services:', error);
  }
}

export async function autoAllocateStaffServices(userId, profession, orgId, clientExecutor = null) {
  const executor = clientExecutor || pool;
  if (!profession || !orgId) return;

  const cleanProf = profession.toLowerCase().trim().replace(/_/g, ' ');
  const serviceNames = DEFAULT_ROLE_SERVICES[cleanProf];
  if (!serviceNames || serviceNames.length === 0) return;

  try {
    const servicesRes = await executor.query(
      `SELECT id, name FROM services WHERE organization_id = $1 AND name = ANY($2)`,
      [orgId, serviceNames]
    );

    const foundServiceIds = servicesRes.rows.map(r => r.id);

    for (const serviceId of foundServiceIds) {
      await executor.query(
        `INSERT INTO consultant_services (organization_id, consultant_id, service_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (consultant_id, service_id) DO NOTHING`,
        [orgId, userId, serviceId]
      );
    }

    await logStaffServiceUpdate(orgId, userId, null, 'auto-allocate', { service_ids: foundServiceIds }, executor);
  } catch (error) {
    console.error(`[DB] Error in autoAllocateStaffServices for user ${userId}:`, error);
  }
}

export async function logStaffServiceUpdate(orgId, staffId, adminUserId, actionType, details, clientExecutor = null) {
  const executor = clientExecutor || pool;
  try {
    // Auto-allocate notifications are skipped — the "Account Approved" notification already
    // informs the staff member. We only notify for explicit admin overrides.
    if (actionType === 'auto-allocate') return;

    const staffRes = await executor.query(`SELECT first_name, last_name FROM profiles WHERE id = $1`, [staffId]);
    const staffName = staffRes.rows.length > 0 
      ? `${staffRes.rows[0].first_name} ${staffRes.rows[0].last_name}` 
      : 'Unknown Staff';

    // Notify the affected staff member only (not a broadcast)
    await executor.query(`
      INSERT INTO notifications (
        organization_id, title, content, type, target_user_id, category, action_payload, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [
      orgId,
      'Your Services Have Been Updated',
      `An administrator has updated your permitted services list.`,
      'info',
      staffId,
      'activity_ledger',
      JSON.stringify({ staff_id: staffId, action_type: actionType, details }),
      adminUserId || null
    ]);
  } catch (error) {
    console.error('[DB] Error in logStaffServiceUpdate:', error);
  }
}

// Run initialization
export const dbReady = initializeDatabase();

export default pool;
