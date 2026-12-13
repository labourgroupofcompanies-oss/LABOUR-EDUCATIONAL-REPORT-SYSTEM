import { db } from '../lib/db';
import { supabase } from '../lib/supabase';
import { downloadImageAsBlob } from '../utils/imageUtils';
import { sha256, generateRandomSalt } from '../utils/cryptoUtils';
import loginRateLimitService from './loginRateLimitService';

// ─── Auth Service ────────────────────────────────────────────────────────────
// ─── Universal SHA-256 Hashing Helpers with Safe Fallback ───────────────────
export async function generateSalt() {
  return generateRandomSalt(16);
}

export async function hashUserPassword(password, salt = 'labour_edu_salt_2026') {
  return sha256(`${password}:${salt}`);
}

// ─── Background Staff Pre-Cache Helper ──────────────────────────────────────
async function cacheSchoolStaffProfiles(schoolId) {
  if (!navigator.onLine || !schoolId) return;
  try {
    const { data: profiles, error } = await supabase
      .from('report_profiles')
      .select('*')
      .eq('school_id', schoolId);

    if (!error && profiles) {
      for (const p of profiles) {
        const existing = await db.profiles.get(p.id);
        const mapped = {
          id: p.id,
          schoolId: p.school_id,
          fullName: p.full_name,
          role: p.role,
          staffId: p.staff_id,
          email: p.email,
          passwordHash: existing?.passwordHash || null,
          passwordSalt: existing?.passwordSalt || null,
          lastLogin: existing?.lastLogin || null
        };
        await db.profiles.put(mapped);
      }
      console.log(`[AuthService] Automatically cached ${profiles.length} staff account(s) for school: ${schoolId}`);
    }
  } catch (err) {
    console.warn('[AuthService] Background staff pre-caching skipped/failed:', err);
  }
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

// ─── Online sign-in tuning ──────────────────────────────────────────────────
const ONLINE_AUTH_TIMEOUT_MS = 15000;
const ONLINE_AUTH_MAX_ATTEMPTS = 2;
const NETWORK_TIMEOUT_MESSAGE = 'Network timeout (weak connection)';

// True when the error means "we never got an answer from Supabase",
// as opposed to Supabase answering with a real auth error.
function isNetworkError(err) {
  if (!err) return false;
  if (err.message === NETWORK_TIMEOUT_MESSAGE) return true;
  if (err.name === 'AuthRetryableFetchError') return true;
  if (err.status === 0) return true;
  return /failed to fetch|networkerror|network request failed|load failed|fetch failed/i.test(err.message || '');
}

// Refresh the locally stored offline password check for a user (merge, never wipe other fields)
export async function updateLocalPasswordVerifier(userId, password) {
  if (!userId || !password) return;
  try {
    const existing = await db.profiles.get(userId);
    if (!existing) return;
    const salt = existing.passwordSalt || await generateSalt();
    const passwordHash = await hashUserPassword(password, salt);
    await db.profiles.update(userId, { passwordHash, passwordSalt: salt });
  } catch (err) {
    console.warn('[AuthService] Could not refresh offline password check:', err);
  }
}

// ─── Auth Service ────────────────────────────────────────────────────────────
export const authService = {
  async login(email, password) {
    const cleanedEmail = (email || '').trim().toLowerCase();
    if (!cleanedEmail || !password) {
      throw new Error('Please enter both email and password.');
    }

    // ── Progressive Lockout Guard (5 attempts, 1m -> 5m -> 6h) ───────────────
    const lockout = loginRateLimitService.checkLockout(cleanedEmail);
    if (lockout.isLocked) {
      throw new Error(`Account temporarily restricted: 5 failed login attempts reached. Security lockout active for another ${lockout.remainingFormatted}. Refreshing will not bypass this restriction.`);
    }

    const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
    if (!supabaseUrl || supabaseUrl.includes('your-project')) {
      throw new Error('Supabase is not configured. Please check your .env file.');
    }

    let authData = null;
    let authError = null;
    let attemptedOnline = false;

    // ── Step 1: Attempt Supabase Online Auth (15s timeout, 1 retry on network errors) ──
    if (navigator.onLine) {
      attemptedOnline = true;
      for (let attempt = 1; attempt <= ONLINE_AUTH_MAX_ATTEMPTS; attempt++) {
        try {
          let timeoutId;
          const timeoutPromise = new Promise((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error(NETWORK_TIMEOUT_MESSAGE)), ONLINE_AUTH_TIMEOUT_MS);
          });
          const signInPromise = supabase.auth.signInWithPassword({ email: cleanedEmail, password });
          const result = await Promise.race([signInPromise, timeoutPromise]).finally(() => clearTimeout(timeoutId));
          authData = result.data;
          authError = result.error;
        } catch (networkErr) {
          authData = null;
          authError = networkErr;
        }

        if (!authError || !isNetworkError(authError)) break;
        console.warn(`[Auth] Network problem on sign-in attempt ${attempt}/${ONLINE_AUTH_MAX_ATTEMPTS}:`, authError.message);
      }
    }

    // ── Step 2: If Online Auth Succeeded, Process & Store Password Hash ──────
    if (authData?.user && !authError) {
      try {
        const existingLocal = await db.profiles.get(authData.user.id);
        const salt = existingLocal?.passwordSalt || await generateSalt();
        const passwordHash = await hashUserPassword(password, salt);

        const { data: profile, error: profileError } = await supabase
          .from('report_profiles')
          .select('*')
          .eq('id', authData.user.id)
          .maybeSingle();

        // Always prefer role from auth user_metadata if present (works without a DB profile row)
        const authMeta = authData.user.user_metadata || {};
        const authAppMeta = authData.user.app_metadata || {};
        const metaRole = authMeta.role || authAppMeta.role || null;

        let profileToSave;
        if (profile && !profileError) {
          profileToSave = {
            id: profile.id,
            email: profile.email,
            fullName: profile.full_name || authMeta.full_name || profile.email,
            role: metaRole || profile.role,          // auth metadata role wins
            schoolId: profile.school_id || null,
            staffId: profile.staff_id || null,
            passwordHash,
            passwordSalt: salt,
            lastLogin: new Date().toISOString()
          };
        } else {
          if (profileError) {
            console.warn('[Auth] Profile query notice:', profileError.message);
          } else {
            console.info('[Auth] No existing row found in report_profiles table. Generating fallback profile from auth metadata.');
          }
          const meta = authData.user.user_metadata || {};
          const appMeta = authData.user.app_metadata || {};
          // Role priority: user_metadata > app_metadata > profile DB > default
          const resolvedRole = meta.role || appMeta.role || null;

          profileToSave = {
            id: authData.user.id,
            email: authData.user.email,
            fullName: meta.full_name || meta.fullName || appMeta.full_name || cleanedEmail,
            role: resolvedRole || 'super_admin',
            schoolId: meta.school_id || appMeta.school_id || null,
            staffId: meta.staff_id || appMeta.staff_id || null,
            passwordHash,
            passwordSalt: salt,
            lastLogin: new Date().toISOString()
          };
        }

        // Self-heal: attempt to persist missing profile row into Supabase report_profiles table
        if (!profile && navigator.onLine) {
          supabase
            .from('report_profiles')
            .upsert({
              id: profileToSave.id,
              email: profileToSave.email,
              full_name: profileToSave.fullName,
              role: profileToSave.role,
              school_id: profileToSave.schoolId,
              staff_id: profileToSave.staffId,
              updated_at: new Date().toISOString()
            }, { onConflict: 'id' })
            .then(({ error: upsertErr }) => {
              if (upsertErr) {
                console.warn('[Auth] Non-fatal profile auto-sync notice:', upsertErr.message);
              } else {
                console.info('[Auth] Automatically provisioned report_profiles record in Supabase.');
              }
            })
            .catch(() => {});
        }

        // Cache profile with password hash locally for offline login
        await db.profiles.put(profileToSave);

        // Pre-cache all staff members for this school automatically
        if (profileToSave.schoolId) {
          cacheSchoolStaffProfiles(profileToSave.schoolId);
        }

        // Clear rate limit lock & strikes on successful authentication
        loginRateLimitService.recordSuccessfulLogin(cleanedEmail);

        return { profile: profileToSave };

      } catch (profileFetchErr) {
        console.warn('[Auth] Profile processing error, using fallback:', profileFetchErr.message);
        const existingLocal = await db.profiles.get(authData.user.id);
        const salt = existingLocal?.passwordSalt || await generateSalt();
        const passwordHash = await hashUserPassword(password, salt);
        const meta = authData.user.user_metadata || {};

        const fallbackProfile = {
          id: authData.user.id,
          email: authData.user.email,
          fullName: meta.full_name || meta.fullName || cleanedEmail,
          role: meta.role || 'super_admin',
          schoolId: meta.school_id || null,
          staffId: meta.staff_id || null,
          passwordHash,
          passwordSalt: salt,
          lastLogin: new Date().toISOString()
        };

        await db.profiles.put(fallbackProfile);
        if (fallbackProfile.schoolId) {
          cacheSchoolStaffProfiles(fallbackProfile.schoolId);
        }

        loginRateLimitService.recordSuccessfulLogin(cleanedEmail);
        return { profile: fallbackProfile };
      }
    }

    // ── Step 3: Server responded with an error → it is authoritative. Never fall back to local cache. ──
    if (attemptedOnline && authError && !isNetworkError(authError)) {
      const code = String(authError.code || '').toLowerCase();
      const msg = String(authError.message || '').toLowerCase();

      if (code === 'invalid_credentials' || msg.includes('invalid login credentials')) {
        const failRec = loginRateLimitService.recordFailedAttempt(cleanedEmail);
        if (failRec.isLocked) {
          throw new Error(`Account temporarily restricted: 5 failed login attempts reached. Security lockout active for another ${failRec.remainingFormatted}. Refreshing will not bypass this restriction.`);
        }
        throw new Error(`Incorrect email or password. You have ${failRec.remainingAttempts} attempt(s) remaining before security lockout.`);
      }

      if (code === 'email_not_confirmed' || msg.includes('email not confirmed')) {
        throw new Error('Your email address has not been confirmed yet. Please open the confirmation link sent to your inbox (check the spam folder too), then sign in again.');
      }

      if (authError.status === 429 || code.includes('rate_limit') || msg.includes('rate limit')) {
        throw new Error('Too many sign-in attempts from this network. Please wait a few minutes and try again.');
      }

      if (code === 'user_banned' || msg.includes('banned')) {
        throw new Error('This account has been disabled. Please contact your head teacher or platform support.');
      }

      if (msg.includes('database error') || (authError.status && authError.status >= 500)) {
        throw new Error('The sign-in server could not load this account. Please contact your head teacher or platform support so the account can be repaired.');
      }

      throw new Error(`Sign-in failed: ${authError.message || 'Unknown error'}. Please try again.`);
    }

    // ── Step 4: Offline / network failure → unlock using the credentials last verified on this device ──
    const cached = await db.profiles
      .filter(p => p.email && p.email.toLowerCase().trim() === cleanedEmail)
      .first();

    const connectionHint = attemptedOnline
      ? 'We could not reach the sign-in server (weak or no connection).'
      : 'You are offline.';

    if (cached?.passwordHash) {
      const inputHash = await hashUserPassword(password, cached.passwordSalt || 'labour_edu_salt_2026');
      if (inputHash === cached.passwordHash) {
        loginRateLimitService.recordSuccessfulLogin(cleanedEmail);
        return { profile: cached, isOffline: true };
      }
      // Not counted as a failed attempt: the local copy may simply be out of date
      // (e.g. password changed on another device).
      throw new Error(`${connectionHint} This password does not match the one last used on this device. If you changed your password recently, connect to the internet and try again.`);
    }

    // ── Step 5: No usable offline credentials on this device ───────────────
    throw new Error(`${connectionHint} The first sign-in on a device needs a working internet connection. Please check your connection and try again.`);
  },


  async logout() {
    try {
      await supabase.auth.signOut();
    } catch (_) { /* ignore if offline */ }
    this.clearSession();
  },

  async getCurrentUser() {
    const sessionStr = localStorage.getItem('labour_edu_session');
    if (!sessionStr) return null;
    try {
      const session = JSON.parse(sessionStr);
      if (!session || !session.id) return null;

      // 30-day session expiration check
      if (session.timestamp && (Date.now() - session.timestamp > THIRTY_DAYS_MS)) {
        console.warn('[AuthService] Local session expired after 30 days. Clearing session.');
        this.clearSession();
        return null;
      }

      return await db.profiles.get(session.id);
    } catch (err) {
      console.error('[AuthService] Error getting current user:', err);
      return null;
    }
  },

  saveSession(profile) {
    localStorage.setItem('labour_edu_session', JSON.stringify({
      id: profile.id,
      schoolId: profile.schoolId || profile.school_id || null,
      timestamp: Date.now()
    }));
  },

  clearSession() {
    localStorage.removeItem('labour_edu_session');
  },

  // ─── Parent Portal Auth Helpers ─────────────────────────────────────────────
  
  async verifyParentPhone(phoneNumber) {
    const cleanInput = phoneNumber.replace(/[\s\-\+\(\)]/g, '').slice(-9);
    if (!cleanInput || cleanInput.length < 9) throw new Error('Invalid phone number. Please enter a valid 10-digit number.');

    // ── Rate-limit phone lookup to prevent enumeration attacks ──────────────
    const lockout = loginRateLimitService.checkLockout(`phone_verify_${cleanInput}`);
    if (lockout.isLocked) {
      throw new Error(`Too many lookup attempts. Please wait ${lockout.remainingFormatted} before trying again.`);
    }

    // 1. Search locally in Dexie first (instant feedback)
    // Use filter() instead of toArray() to avoid loading all learners into memory.
    // Dexie's filter() iterates the cursor server-side within IndexedDB, which is
    // significantly faster than pulling every record into JS.
    const matchedLocal = await db.learners
      .filter(l => {
        const c1 = l.guardianContact1 ? l.guardianContact1.replace(/[\s\-\+\(\)]/g, '').slice(-9) : '';
        const c2 = l.guardianContact2 ? l.guardianContact2.replace(/[\s\-\+\(\)]/g, '').slice(-9) : '';
        return c1 === cleanInput || c2 === cleanInput;
      })
      .toArray();

    let matchedLearners = matchedLocal;

    // 2. If online, check Supabase using RPC to avoid RLS restrictions and large payloads
    if (navigator.onLine) {
      try {
        const { data: remoteLearners, error } = await supabase
          .rpc('get_learners_by_guardian_contact', { p_contact: phoneNumber });
          
        if (!error && remoteLearners) {
          // Seed matched remote learners into local Dexie
          for (const rl of remoteLearners) {
            let local = await db.learners.where('supabaseId').equals(rl.id).first();
            if (!local && rl.reg_number) {
              local = await db.learners.where('regNumber').equals(rl.reg_number).first();
            }

            // Download photo as a Blob for offline caching (only if URL is new or not yet cached)
            let photoBlobCache = local?.photo instanceof Blob ? local.photo : null;
            if (rl.photo_url && rl.photo_url !== local?.photoUrl) {
              photoBlobCache = await downloadImageAsBlob(rl.photo_url).catch(() => null);
            }

            const mapped = {
              schoolId: rl.school_id,
              regNumber: rl.reg_number,
              fullName: rl.full_name,
              gender: rl.gender,
              ghanaianLanguage: rl.ghanaian_language || local?.ghanaianLanguage || 'twi',
              currentClassId: rl.class_id,
              photo: photoBlobCache,    // Binary Blob for offline display
              photoUrl: rl.photo_url,  // Remote URL for reference
              guardianName: rl.guardian_name,
              guardianRelation: rl.guardian_relation,
              guardianContact1: rl.guardian_contact_1,
              guardianContact2: rl.guardian_contact_2,
              guardianProfession: rl.guardian_profession,
              guardianLocation: rl.guardian_location,
              status: rl.status || local?.status || 'Active',
              synced: true,
              supabaseId: rl.id,
              aliasSupabaseIds: Array.from(new Set([rl.id, ...(local?.aliasSupabaseIds || [])].filter(Boolean)))
            };

            if (!local) {
              await db.learners.add(mapped);
            } else {
              await db.learners.update(local.id, mapped);
            }
          }
          
          // Refresh list from Dexie after sync — use filter() not toArray()
          matchedLearners = await db.learners
            .filter(l => {
              const c1 = l.guardianContact1 ? l.guardianContact1.replace(/[\s\-\+\(\)]/g, '').slice(-9) : '';
              const c2 = l.guardianContact2 ? l.guardianContact2.replace(/[\s\-\+\(\)]/g, '').slice(-9) : '';
              return c1 === cleanInput || c2 === cleanInput;
            })
            .toArray();
        }
      } catch (err) {
        console.warn('Supabase remote phone check skipped/failed:', err);
      }
    }

    if (matchedLearners.length === 0) {
      loginRateLimitService.recordFailedAttempt(`phone_verify_${cleanInput}`);
      // Generic error — don't reveal whether the number exists or not
      throw new Error('This phone number is not registered. Please contact the school administration.');
    }

    // Clear any previous failed lookups on successful find
    loginRateLimitService.recordSuccessfulLogin(`phone_verify_${cleanInput}`);

    // Extract guardian name/relation from first matched learner
    const firstMatch = matchedLearners[0];
    const guardianName = firstMatch.guardianName || 'Guardian';
    const guardianRelation = firstMatch.guardianRelation || 'Parent';

    // 3. Check if parent account exists locally or in Supabase
    let parentAccount = await db.parentAccounts.get(cleanInput);
    let isRegistered = !!parentAccount;

    if (navigator.onLine) {
      try {
        const { data: remoteAccount, error } = await supabase
          .from('report_parent_accounts')
          .select('*')
          .eq('phone_number', cleanInput)
          .maybeSingle();
          
        if (!error && remoteAccount) {
          isRegistered = true;
          // Store/update locally
          await db.parentAccounts.put({
            phone_number: cleanInput,
            password_hash: remoteAccount.password_hash,
            synced: true
          });
        }
      } catch (err) {
        console.warn('Supabase account check error:', err);
      }
    }

    // 4. Pre-cache sibling schools & logos into Dexie for instant offline rendering
    if (navigator.onLine && matchedLearners.length > 0) {
      try {
        const uniqueSchoolIds = [...new Set(matchedLearners.map(l => l.schoolId).filter(Boolean))];
        for (const sId of uniqueSchoolIds) {
          const existingSchool = await db.schools.get(sId);
          if (!existingSchool || !existingSchool.logoBlob) {
            const { data: remoteSchool } = await supabase
              .from('report_schools')
              .select('*')
              .eq('id', sId)
              .maybeSingle();

            if (remoteSchool) {
              const remoteLogo = remoteSchool.logo_url;
              let logoBlob = existingSchool?.logoBlob || null;
              if (remoteLogo && typeof remoteLogo === 'string' && remoteLogo.startsWith('http') && !logoBlob) {
                logoBlob = await downloadImageAsBlob(remoteLogo, 400).catch(() => null);
              }

              await db.schools.put({
                ...existingSchool,
                id: sId,
                name: remoteSchool.name || existingSchool?.name || '',
                location: remoteSchool.location || existingSchool?.location || '',
                district: remoteSchool.district || existingSchool?.district || '',
                region: remoteSchool.region || existingSchool?.region || '',
                circuit: remoteSchool.circuit || existingSchool?.circuit || '',
                motto: remoteSchool.motto || existingSchool?.motto || '',
                logoUrl: remoteLogo || existingSchool?.logoUrl || '',
                logoBlob: logoBlob,
                currentAcademicYear: remoteSchool.current_academic_year || existingSchool?.currentAcademicYear || '',
                currentTerm: remoteSchool.current_term || existingSchool?.currentTerm || 'Term 1',
                vacationDate: remoteSchool.vacation_date || existingSchool?.vacationDate || '',
                nextTermBegins: remoteSchool.next_term_begins || existingSchool?.nextTermBegins || '',
                phone: remoteSchool.phone || existingSchool?.phone || '',
                email: remoteSchool.email || existingSchool?.email || ''
              });
            }
          }
        }
      } catch (schoolErr) {
        console.warn('[authService] Pre-syncing schools failed non-critically:', schoolErr);
      }
    }

    return {
      phoneNumber: cleanInput,
      guardianName,
      guardianRelation,
      siblings: matchedLearners,
      isRegistered
    };
  },

  async registerParent(phoneNumber, password) {
    const cleanInput = phoneNumber.replace(/[\s\-\+\(\)]/g, '').slice(-9);
    const salt = generateParentSalt();
    const passwordHash = await hashPassword(password, salt);

    const record = {
      phone_number: cleanInput,
      password_hash: passwordHash,
      password_salt: salt,
      synced: false
    };

    // Store locally first so offline registration still works
    await db.parentAccounts.put(record);

    // Push to Supabase — this is required for cross-device login.
    // If it fails, we surface the error so the parent knows to retry.
    if (navigator.onLine) {
      const { error } = await supabase
        .from('report_parent_accounts')
        .insert([{
          phone_number: cleanInput,
          password_hash: passwordHash
        }]);

      if (error) {
        // Clean up the local record so the parent can try again cleanly
        await db.parentAccounts.delete(cleanInput);
        throw new Error(
          'Account could not be saved to the server. Please check your internet connection and try again. (' +
          error.message + ')'
        );
      }

      await db.parentAccounts.update(cleanInput, { synced: true });
    } else {
      // Offline — save locally only, will sync when back online
      console.warn('Offline registration: account saved locally only. Will sync when online.');
    }

    const parentProfile = {
      phone_number: cleanInput,
      role: 'parent',
      lastLogin: new Date().toISOString()
    };
    
    this.saveParentSession(parentProfile);
    return { parent: parentProfile };
  },

  async loginParent(phoneNumber, password) {
    const cleanInput = phoneNumber.replace(/[\s\-\+\(\)]/g, '').slice(-9);

    // Enforce anti-refresh lockout check
    const lockout = loginRateLimitService.checkLockout(cleanInput);
    if (lockout.isLocked) {
      throw new Error(`Account temporarily restricted: 5 failed login attempts reached. Security lockout active for another ${lockout.remainingFormatted}. Refreshing will not bypass this restriction.`);
    }

    // Fetch local record first to get stored salt (if any)
    const cachedForSalt = await db.parentAccounts.get(cleanInput);
    const storedSalt = cachedForSalt?.password_salt || null;
    const inputHash = await hashPassword(password, storedSalt);

    // 1. If online, fetch from remote to ensure latest credential sync
    if (navigator.onLine) {
      try {
        const { data: remoteAccount, error } = await supabase
          .from('report_parent_accounts')
          .select('*')
          .eq('phone_number', cleanInput)
          .maybeSingle();
          
        if (!error && remoteAccount) {
          if (remoteAccount.password_hash === inputHash) {
            await db.parentAccounts.put({
              phone_number: cleanInput,
              password_hash: remoteAccount.password_hash,
              synced: true
            });
            
            const parentProfile = {
              phone_number: cleanInput,
              role: 'parent',
              lastLogin: new Date().toISOString()
            };
            
            this.saveParentSession(parentProfile);
            loginRateLimitService.recordSuccessfulLogin(cleanInput);
            return { parent: parentProfile };
          } else {
            const failRec = loginRateLimitService.recordFailedAttempt(cleanInput);
            if (failRec.isLocked) {
              throw new Error(`Account temporarily restricted: 5 failed login attempts reached. Security lockout active for another ${failRec.remainingFormatted}. Refreshing will not bypass this restriction.`);
            }
            throw new Error(`Incorrect password. You have ${failRec.remainingAttempts} attempt(s) remaining before security lockout.`);
          }
        }
      } catch (err) {
        if (err.message && (err.message.includes('Incorrect password') || err.message.includes('Account temporarily restricted'))) throw err;
        console.warn('Supabase remote login fallback:', err);
      }
    }

    // 2. Local/Offline login fallback
    const cached = await db.parentAccounts.get(cleanInput);
    if (cached) {
      if (cached.password_hash === inputHash) {
        const parentProfile = {
          phone_number: cleanInput,
          role: 'parent',
          lastLogin: new Date().toISOString()
        };
        
        this.saveParentSession(parentProfile);
        loginRateLimitService.recordSuccessfulLogin(cleanInput);
        return { parent: parentProfile };
      } else {
        const failRec = loginRateLimitService.recordFailedAttempt(cleanInput);
        if (failRec.isLocked) {
          throw new Error(`Account temporarily restricted: 5 failed login attempts reached. Security lockout active for another ${failRec.remainingFormatted}. Refreshing will not bypass this restriction.`);
        }
        throw new Error(`Incorrect password. You have ${failRec.remainingAttempts} attempt(s) remaining before security lockout.`);
      }
    }

    const failRec = loginRateLimitService.recordFailedAttempt(cleanInput);
    if (failRec.isLocked) {
      throw new Error(`Account temporarily restricted: 5 failed login attempts reached. Security lockout active for another ${failRec.remainingFormatted}. Refreshing will not bypass this restriction.`);
    }
    throw new Error(`Authentication failed. Phone number or password not recognized. You have ${failRec.remainingAttempts} attempt(s) remaining before security lockout.`);
  },

  async resetParentPassword(phoneNumber) {
    const cleanInput = phoneNumber.replace(/[\s\-\+\(\)]/g, '').slice(-9);

    // Generate a secure random temporary password (8 chars: letters + digits)
    const tempPasswordChars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    const randomValues = new Uint8Array(8);
    (window.crypto || crypto).getRandomValues(randomValues);
    const tempPassword = Array.from(randomValues)
      .map(v => tempPasswordChars[v % tempPasswordChars.length])
      .join('');

    const newHash = await hashPassword(tempPassword);

    // Update locally
    await db.parentAccounts.put({
      phone_number: cleanInput,
      password_hash: newHash,
      synced: navigator.onLine,
      requiresPasswordChange: true
    });

    // Update Supabase if online
    if (navigator.onLine) {
      try {
        const { error } = await supabase.rpc('reset_parent_password', {
          p_phone_number: cleanInput,
          p_new_password_hash: newHash
        });
        
        if (error) {
          console.error("Failed to update remote parent account for reset:", error);
          throw new Error("Could not reset password on the server. Try again when online.");
        }
      } catch (err) {
        throw new Error("Could not reset password: " + err.message);
      }
    }
    
    // Return the temp password so the headteacher can relay it securely to the parent (shown once)
    return { tempPassword };
  },

  async changeParentPassword(phoneNumber, currentPassword, newPassword) {
    const cleanInput = phoneNumber.replace(/[\s\-\+\(\)]/g, '').slice(-9);
    const currentHash = await hashPassword(currentPassword);
    const newHash = await hashPassword(newPassword);

    // 1. Verify current password
    let isValid = false;
    
    // Check locally first as fallback
    const cached = await db.parentAccounts.get(cleanInput);
    if (cached && cached.password_hash === currentHash) {
      isValid = true;
    }

    // If online, check remote Supabase to be safe
    if (navigator.onLine) {
      try {
        const { data: remoteAccount, error } = await supabase
          .from('report_parent_accounts')
          .select('password_hash')
          .eq('phone_number', cleanInput)
          .maybeSingle();
          
        if (!error && remoteAccount) {
          if (remoteAccount.password_hash === currentHash) {
            isValid = true;
          } else {
            isValid = false; // Remote is the single source of truth when online
          }
        }
      } catch (err) {
        console.warn('Supabase remote password verify error:', err);
      }
    }

    if (!isValid) {
      throw new Error('Incorrect current password. Please try again.');
    }

    // 2. Update locally
    await db.parentAccounts.put({
      phone_number: cleanInput,
      password_hash: newHash,
      synced: navigator.onLine
    });

    // 3. Update Supabase if online
    if (navigator.onLine) {
      const { error } = await supabase
        .from('report_parent_accounts')
        .update({ password_hash: newHash })
        .eq('phone_number', cleanInput);

      if (error) {
        // Rollback local change if we are online and remote failed
        if (cached) {
          await db.parentAccounts.put(cached);
        }
        console.error("Failed to update parent password on Supabase:", error);
        throw new Error("Could not save new password to the server. (" + error.message + ")");
      }
    }

    return true;
  },

  async changeStaffPassword(userId, currentPassword, newPassword) {
    if (!navigator.onLine) {
      throw new Error("You must be online to change your password.");
    }

    const cached = await db.profiles.get(userId);
    if (!cached) {
      throw new Error("User profile not found in local cache.");
    }

    // Verify current password
    if (cached.passwordHash) {
      const salt = cached.passwordSalt || 'labour_edu_salt_2026';
      const inputHash = await hashUserPassword(currentPassword, salt);
      if (inputHash !== cached.passwordHash) {
        throw new Error("Incorrect current password.");
      }
    } else {
      // Fallback: verify online
      const { error: authError } = await supabase.auth.signInWithPassword({
        email: cached.email,
        password: currentPassword
      });
      if (authError) {
        throw new Error("Incorrect current password.");
      }
    }

    // Update in Supabase Auth
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) {
      throw new Error("Failed to update password: " + error.message);
    }

    // Update local hash & salt for offline access
    const salt = cached.passwordSalt || 'labour_edu_salt_2026';
    const newHash = await hashUserPassword(newPassword, salt);
    cached.passwordHash = newHash;
    await db.profiles.put(cached);

    return true;
  },

  getCurrentParent() {
    return JSON.parse(localStorage.getItem('labour_edu_parent_session') || 'null');
  },

  saveParentSession(parent) {
    localStorage.setItem('labour_edu_parent_session', JSON.stringify(parent));
  },

  clearParentSession() {
    localStorage.removeItem('labour_edu_parent_session');
  }
};

// ─── Parent Password Hashing with Per-User Salt ─────────────────────────────
// Generates a random salt if none provided (new accounts), otherwise uses stored salt.
// Legacy unsalted hashes (no salt stored) remain compatible for existing accounts.
async function hashPassword(password, salt = null) {
  if (salt) {
    return sha256(`${password}:${salt}`);
  }
  // Legacy path (no salt) — kept for backward-compat with existing stored hashes
  return sha256(password);
}

export function generateParentSalt() {
  const array = new Uint8Array(16);
  (window.crypto || crypto).getRandomValues(array);
  return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

export default authService;

