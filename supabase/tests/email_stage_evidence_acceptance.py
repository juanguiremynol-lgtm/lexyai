"""Acceptance for email_stage_evidence_install_20261230.sql.

Starts a throwaway local PostgreSQL, installs the production function bodies,
proves the original defect, applies the migration and runs synthetic cases.
Never connects to an application database. Run: python3 <this file>
"""
import os, pathlib, shutil, subprocess, tempfile, threading, time, uuid
import psycopg2

HERE = pathlib.Path(__file__).parent
BASE = (HERE / 'fixtures/email_stage_evidence_baseline.sql').read_text()
INSTALL = (HERE / '../release/email_stage_evidence_install_20261230.sql').read_text()
for k in [k for k in os.environ if k.startswith('PG')]: del os.environ[k]
tmp = tempfile.mkdtemp(prefix='stage-evidence-'); os.chmod(tmp, 0o777)
PORT = '55471'
def pg(*a):
    cmd = list(a)
    if os.getuid() == 0: cmd = ['setpriv', '--reuid=65534', '--regid=65534', '--clear-groups'] + cmd
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, cwd='/tmp')
def connect():
    c = psycopg2.connect(host='127.0.0.1', port=PORT, user='postgres', dbname='postgres'); c.autocommit = True; return c

U, ORG, OTHER = (str(uuid.uuid4()) for _ in range(3))
RAD = '05001310301120260058600'
passed = 0; seq = 0
def check(name, ok, detail=''):
    global passed
    assert ok, f'FAIL {name}: {detail}'
    passed += 1; print('ok', name)

try:
    pg('initdb', '-D', tmp + '/d', '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C.UTF-8')
    pg('pg_ctl', '-D', tmp + '/d', '-o', f'-p {PORT} -k {tmp} -c listen_addresses=127.0.0.1', '-l', tmp + '/log', '-w', 'start')
    db = connect(); q = db.cursor()
    def one(sql, *a):
        q.execute(sql, a or None); r = q.fetchone(); return r[0] if r and len(r) == 1 else r
    def rad(): 
        global seq; seq += 1; return f'0500131030112026{seq:05d}00'
    def matter(wf='TUTELA', stage='TUTELA_RADICADA', **k):
        k = {'radicado': rad(), **k}; cols = ''.join(', ' + c for c in k)
        i = one(f"INSERT INTO work_items(owner_id,organization_id,workflow_type,stage{cols}) VALUES(%s,%s,%s,%s{',%s'*len(k)}) RETURNING id", U, ORG, wf, stage, *k.values())
        return i, k['radicado']
    def mail(w, sub='AUTO_ADMISORIO', subject='NOTIFICACION AUTO ADMISORIO DE ACCION DE TUTELA', at='2026-12-18 12:48+00', **k):
        k = {'internet_message_id': str(uuid.uuid4()), 'sender': 'ccto11me@cendoj.ramajudicial.gov.co', 'user_id': U, **k}
        cols = ''.join(', ' + c for c in k)
        return one(f"INSERT INTO work_item_email_links(work_item_id,organization_id,evidence_subtype,subject,received_at{cols}) VALUES(%s,%s,%s,%s,%s{',%s'*len(k)}) RETURNING id", w, ORG, sub, subject, at, *k.values())
    def act(w, r, text='Auto admite tutela', day='2026-12-17', source='cpnu', cur=None):
        (cur or q).execute("INSERT INTO work_item_acts(work_item_id,source_radicado,description,act_date,source) VALUES(%s,%s,%s,%s,%s)", (w, r, text, day, source))
    def pub(w, r, raw, title='x', source='publicaciones', path='a/b/c.pdf', day='2026-12-17'):
        import json
        q.execute("INSERT INTO work_item_publicaciones(work_item_id,source_radicado,raw_data,title,source,pdf_storage_path,fecha_providencia) VALUES(%s,%s,%s,%s,%s,%s,%s)", (w, r, json.dumps({'raw_data': raw}), title, source, path, day + ' 12:00+00'))
    stage = lambda w: one('SELECT stage FROM work_items WHERE id=%s', w)
    dec = lambda l: one("SELECT status, reason_codes FROM stage_evidence_decisions WHERE link_id=%s", l)
    pend = lambda w: one("SELECT count(*) FROM work_item_stage_suggestions WHERE work_item_id=%s AND status='PENDING'", w)
    chips = lambda l: one("SELECT string_agg(effect_type||':'||label,' | ' ORDER BY effect_type,label) FROM work_item_email_link_effects WHERE link_id=%s", l) or ''

    q.execute(BASE)
    # --- the production defect, on the untouched functions
    w0, _ = matter(); l0 = mail(w0)
    check('baseline reproduces defect: notice only, no proposal', pend(w0) == 0 and chips(l0).startswith('NOTICIA_INFORMATIVA'))
    q.execute(INSTALL)
    check('install replays nothing historical', one('SELECT count(*) FROM stage_evidence_decisions') == 0 and pend(w0) == 0)
    check('audit view lists the omitted email', one("SELECT situacion FROM v_email_stage_omissions WHERE link_id=%s", l0) == 'OMITIDO')
    q.execute("UPDATE work_item_email_links SET evidence_subtype=evidence_subtype, link_status=link_status WHERE id=%s", (l0,))
    check('identical sync rewrite does not replay history', dec(l0) is None and pend(w0) == 0)

    # --- tutela, gap=false
    w, r = matter(); l = mail(w)
    check('tutela gap=false: actionable proposal, stage untouched', dec(l)[0] == 'PROPOSED' and dec(l)[1] == ['SIN_CORROBORACION'] and pend(w) == 1 and stage(w) == 'TUTELA_RADICADA', dec(l))
    check('no term or closure created', one("SELECT count(*) FROM work_item_deadlines WHERE work_item_id=%s", w) == 0)
    act(w, r)
    check('late official act applies the stage', stage(w) == 'TUTELA_ADMITIDA' and dec(l)[0] == 'APPLIED' and pend(w) == 0, dec(l))
    check('applied decision keeps the evidence', one("SELECT corroboration->>'relation' FROM stage_evidence_decisions WHERE link_id=%s", l) == 'ACTUACION' and 'Etapa actualizada' in chips(l))
    w, r = matter(); act(w, r); l = mail(w)
    check('reverse order gives the same result', stage(w) == 'TUTELA_ADMITIDA' and dec(l)[0] == 'APPLIED')
    q.execute("SELECT apply_email_evidence_effects(%s), apply_email_evidence_effects(%s)", (l, l))
    check('idempotent replay', one('SELECT count(*) FROM stage_evidence_decisions WHERE link_id=%s', l) == 1 and stage(w) == 'TUTELA_ADMITIDA')
    q.execute("DELETE FROM work_item_email_links WHERE id=%s", (l,))
    check('unlinking the email keeps the audit row', one("SELECT count(*) FROM stage_evidence_decisions WHERE work_item_id=%s AND status='APPLIED'", w) == 1)

    # --- civil
    w, r = matter('CGP', 'RADICADO', cgp_phase='FILING', cgp_phase_source='MANUAL'); l = mail(w, subject='Notifica auto admisorio')
    check('civil proposal uses the movable catalogue stage', one("SELECT suggested_stage FROM work_item_stage_suggestions WHERE work_item_id=%s", w) == 'ADMISION')
    act(w, r, 'Auto Admite')
    check('civil applied with phase', one('SELECT stage, cgp_phase::text FROM work_items WHERE id=%s', w) == ('ADMISION', 'PROCESS'))
    for wf, st, sub, text, to in [('CPACA','DEMANDA_RADICADA','AUTO_ADMISORIO','Auto admisorio de la demanda','AUTO_ADMISORIO'),
                                  ('EJECUTIVO','RADICACION','MANDAMIENTO_PAGO','Auto libra mandamiento ejecutivo','MANDAMIENTO_PAGO'),
                                  ('EJECUTIVO','NOTIFICACION_MANDAMIENTO','SEGUIR_ADELANTE','Auto ordena seguir adelante ejecucion','SEGUIR_ADELANTE'),
                                  ('TUTELA','TUTELA_ADMITIDA','FALLO_SENTENCIA','Sentencia tutela primera instancia - CONCEDE','FALLO_PRIMERA_INSTANCIA'),
                                  ('LABORAL','AUDIENCIA_INICIAL','FALLO_SENTENCIA','Sentencia','SENTENCIA_1A_INSTANCIA'),
                                  ('PENAL_906','JUICIO_ORAL','FALLO_SENTENCIA','Sentencia','SENTENCIA')]:
        w, r = matter(wf, st); act(w, r, text); l = mail(w, sub, 'Notificacion judicial')
        check(f'{wf} {sub} corroborated', stage(w) == to and dec(l)[0] == 'APPLIED', (stage(w), dec(l)))
    w, r = matter('LABORAL', 'ADMISION_PENDIENTE'); l = mail(w, subject='Auto admisorio')
    check('no catalogue stage: durable visible review', dec(l) == ('REVIEW', ['SIN_ETAPA_EN_CATALOGO']) and 'Etapa por revisar' in chips(l), dec(l))
    w, r = matter('CPACA', 'TRASLADO_DEMANDA'); act(w, r, 'Auto fija fecha audiencia inicial'); l = mail(w, 'CITACION_AUDIENCIA', 'Citacion audiencia inicial')
    check('ambiguous type is only proposed', dec(l)[0] == 'PROPOSED' and stage(w) == 'TRASLADO_DEMANDA', dec(l))

    # --- non admission and wording traps
    for text in ['Auto inadmite demanda', 'Auto Inadmite - Auto No Avoca - ORDENA SUBSANAR, SO PENA DE RECHAZO.', 'Auto Decide - Rechaza la demanda por falta de competencia', 'Auto Admisorio YO Inadmisorio', 'Auto rechazando demanda y devolver anexos sin desglose']:
        w, r = matter('CGP', 'RADICADO'); l = mail(w, subject='Notifica auto admisorio'); act(w, r, text, '2026-12-18')
        check(f'"{text}": never admitted, proposal withdrawn, review kept', stage(w) == 'RADICADO' and dec(l) == ('REVIEW', ['CONTRADICE_FUENTE_OFICIAL']) and pend(w) == 0, (stage(w), dec(l)))
    w, r = matter('CGP', 'RADICADO'); act(w, r, 'Auto inadmite demanda', '2026-11-20'); act(w, r, 'Auto admite demanda', '2026-12-17'); mail(w, subject='Notifica auto admisorio')
    check('earlier inadmission does not block a later admission', stage(w) == 'ADMISION')
    for text in ['Auto admite llamamiento en garantia', 'Auto admitiendo recurso de apelacion', 'Auto admite reforma o sustitución de demanda',
                 'Notificación auto admisorio', 'Recepción memorial - auto admisorio', 'Auto que admite la coadyuvancia']:
        check(f'"{text}" is not an admission', one('SELECT official_stage_fact(%s)', text) is None)
    w, r = matter('CPACA', 'DEMANDA_RADICADA'); l = mail(w, 'INADMISION', 'Auto inadmite')
    check('inadmission email is reviewed, never an admission', dec(l)[0] == 'REVIEW' and stage(w) == 'DEMANDA_RADICADA')

    # --- duplicates and self-corroboration
    w, r = matter(); m = str(uuid.uuid4()); l = mail(w, internet_message_id=m); l2 = mail(w, internet_message_id=m); l3 = mail(w)
    act(w, r, 'Auto admite tutela', source='email')
    check('duplicate emails never corroborate each other', stage(w) == 'TUTELA_RADICADA' and pend(w) == 1 and dec(l2)[0] == dec(l3)[0] == 'PROPOSED')
    act(w, r); act(w, r)
    check('duplicate official act applies once', stage(w) == 'TUTELA_ADMITIDA' and one("SELECT count(*) FROM stage_evidence_decisions WHERE work_item_id=%s AND status='APPLIED'", w) == 1)

    # --- verified providencia versus file name
    ok = lambda r, **k: {'fuente': 'tabla_estado', 'descripcion': 'Auto Admite - Demanda, ordena notificar', 'paquete': {'radicado': r, 'paginas_caso': [[1, 2]]}, **k}
    w, r = matter('CGP', 'RADICADO'); l = mail(w, subject='Auto admisorio', attachment_names=['AutoAdmisorio.pdf'])
    pub(w, r, ok(r, fuente='pdf_individual', descripcion='Auto admite demanda'), title='Auto admite demanda.pdf')
    pub(w, r, ok(r), path=None); pub(w, r, ok(rad())); pub(w, rad(), ok(r))
    check('file names, missing PDF and other radicado do not corroborate', stage(w) == 'RADICADO' and dec(l)[0] == 'PROPOSED', dec(l))
    pub(w, r, ok(r))
    check('verified providencia applies', stage(w) == 'ADMISION' and one("SELECT corroboration->>'relation' FROM stage_evidence_decisions WHERE link_id=%s", l) == 'PROVIDENCIA')
    txt = lambda r, body: {'fuente': 'pdf_individual', 'paquete': {'radicado': r, 'paginas_caso': [1]}, 'texto_auto': f'Radicado {r[:5]} {r[5:7]} {r[7:12]} {r[12:16]}-{r[16:21]} {r[21:]}\n{body}'}
    w, r = matter('CGP', 'RADICADO'); mail(w, subject='Auto admisorio'); pub(w, r, txt(r, 'Seria del caso admitir la demanda, pero RESUELVE: ADMITIR la demanda'))
    check('hypothetical wording is not operative', stage(w) == 'RADICADO')
    pub(w, r, txt(r, 'el juzgado dispone:\n\nADMITIR la presente demanda'))
    check('operative text with full radicado applies', stage(w) == 'ADMISION')
    w, r = matter('CPACA', 'DEMANDA_RADICADA'); mail(w, subject='Auto admisorio'); pub(w, r, {'Radicacion': r, 'hash_documento': 'AB', 'Actuación': 'Auto admisorio de la demanda'}, source='samai_estados')
    check('SAMAI providencia applies', stage(w) == 'AUTO_ADMISORIO')

    # --- collision
    w, r = matter(); act(w, r); l = mail(w, subject='Auto admisorio 05001-31-03-011-2025-99999-00')
    check('other radicado in the subject: review', dec(l) == ('REVIEW', ['COLISION_DE_RADICADO']) and stage(w) == 'TUTELA_RADICADA', dec(l))
    m = str(uuid.uuid4()); wa, ra = matter(); wb, rb = matter(); act(wb, rb); la = mail(wa, internet_message_id=m); lb = mail(wb, internet_message_id=m)
    check('one email on two matters: never automatic', dec(lb)[1] == ['COLISION_DE_RADICADO'] and stage(wb) == 'TUTELA_RADICADA')
    w, r = matter(); act(w, r[:-2] + '01'); l = mail(w)
    check('act from another instance does not corroborate', stage(w) == 'TUTELA_RADICADA' and dec(l)[0] == 'PROPOSED')

    # --- regression / later stage
    w, r = matter(stage='FALLO_PRIMERA_INSTANCIA'); act(w, r); l = mail(w)
    check('later stage is respected', stage(w) == 'FALLO_PRIMERA_INSTANCIA' and dec(l)[0] == 'REACHED' and pend(w) == 0)
    w, r = matter('CGP', 'RECURSO'); l = mail(w, 'FALLO_SENTENCIA', 'Sentencia')
    check('legacy/unknown rank cannot regress', stage(w) == 'RECURSO' and dec(l)[0] == 'REACHED')

    # --- manual locks
    for k, code in [({'last_stage_change_source': 'MANUAL_USER'}, 'ETAPA_FIJADA_POR_USUARIO'), ({'last_stage_change_by_user_id': U}, 'ETAPA_FIJADA_POR_USUARIO'), ({'lifecycle_state': 'PAUSED'}, 'ASUNTO_EN_PAUSA')]:
        w, r = matter(**k); act(w, r); l = mail(w)
        check(f'{k}: proposal, not automatic', dec(l) == ('PROPOSED', [code]) and stage(w) == 'TUTELA_RADICADA' and pend(w) == 1, dec(l))
    for k, code in [({'stage_inference_enabled': False}, 'SUGERENCIAS_DESACTIVADAS'), ({'lifecycle_state': 'ARCHIVED'}, 'ASUNTO_NO_ACTIVO')]:
        w, r = matter(**k); act(w, r); l = mail(w)
        check(f'{k}: review only', dec(l) == ('REVIEW', [code]) and stage(w) == 'TUTELA_RADICADA' and pend(w) == 0, dec(l))
    w, r = matter(); l = mail(w); q.execute("UPDATE work_item_stage_suggestions SET status='DISMISSED' WHERE work_item_id=%s", (w,)); act(w, r); l2 = mail(w)
    check('lawyer dismissal wins over later evidence', dec(l)[0] == 'RESOLVED' and dec(l2) == ('REVIEW', ['DESCARTADA_POR_USUARIO']) and stage(w) == 'TUTELA_RADICADA', (dec(l), dec(l2)))
    w, r = matter(); act(w, r); l = mail(w, sender='alguien@gmail.com'); l2 = mail(w, sender='x@ramajudicial.gov.co.evil.com')
    check('non judicial or lookalike sender: proposal only', dec(l)[1] == dec(l2)[1] == ['REMITENTE_NO_JUDICIAL'] and stage(w) == 'TUTELA_RADICADA')
    w, r = matter(); act(w, r); l = mail(w, user_id=OTHER)
    check('email of another member is not automatic', dec(l)[1] == ['CORREO_DE_OTRO_USUARIO'])
    w, r = matter(); q.execute("INSERT INTO workflow_stage_transitions VALUES('TUTELA','TUTELA_RADICADA','TUTELA_ADMITIDA',true,true)"); act(w, r); l = mail(w)
    check('catalogue transition needing the user is not automatic', dec(l)[1] == ['TRANSICION_NO_AUTOMATICA']); q.execute('DELETE FROM workflow_stage_transitions')

    # --- standing proposals and hygiene
    w, r = matter('CGP', 'RADICADO'); q.execute("INSERT INTO work_item_stage_suggestions(work_item_id,organization_id,owner_id,source_type,event_fingerprint,suggested_stage,confidence,status,event_date) VALUES(%s,%s,%s,'ACTUACION','f','NOTIFICACION',.8,'PENDING','2026-12-01')", (w, ORG, U)); l = mail(w, subject='Auto admisorio')
    check('official proposal is not displaced by email', dec(l)[0] == 'REVIEW' and dec(l)[1][0] == 'PROPUESTA_OFICIAL_PENDIENTE' and one("SELECT suggested_stage FROM work_item_stage_suggestions WHERE work_item_id=%s AND status='PENDING'", w) == 'NOTIFICACION')
    w, r = matter(); l = mail(w); act(w, r, 'Notificación por correo electrónico', '2026-12-20'); q.execute('SELECT dismiss_superseded_stage_suggestions()')
    check('nightly hygiene turns a lost proposal into a review', dec(l) == ('REVIEW', ['PROPUESTA_NO_VIGENTE']) and 'Etapa por revisar' in chips(l), dec(l))
    act(w, r)
    check('and later corroboration still applies it', stage(w) == 'TUTELA_ADMITIDA' and dec(l)[0] == 'APPLIED')
    w, r = matter(); l = mail(w); q.execute("UPDATE work_item_email_links SET evidence_subtype='REQUERIMIENTO' WHERE id=%s", (l,))
    check('reclassified email withdraws its proposal', pend(w) == 0 and one("SELECT status FROM stage_evidence_decisions WHERE link_id=%s", l) == 'SUPERSEDED')

    # --- coverage gap and administrative flows keep their behaviour
    q.execute("INSERT INTO despacho_coverage VALUES('99999','cpnu',false)")
    w, r = matter(radicado='99999310301120260000100'); l = mail(w)
    check('gap=true still suggests, opens its term and records the act', dec(l)[0] == 'PROPOSED' and one('SELECT count(*) FROM work_item_deadlines WHERE work_item_id=%s', w) == 1 and one("SELECT count(*) FROM work_item_acts WHERE work_item_id=%s AND source='email'", w) == 1 and stage(w) == 'TUTELA_RADICADA')
    w, r = matter('PETICION', 'RADICADA'); l = mail(w, subject='x')
    check('petitions stay outside this rule', dec(l) is None and 'NOTICIA_INFORMATIVA' in chips(l))

    # --- failure isolation
    w, r = matter(); q.execute("ALTER TABLE stage_evidence_decisions ADD CONSTRAINT boom CHECK (evidence_subtype<>'AUTO_ADMISORIO') NOT VALID"); l = mail(w); act(w, r); q.execute('ALTER TABLE stage_evidence_decisions DROP CONSTRAINT boom')
    check('internal failure keeps email and act, is logged and audited', one('SELECT count(*) FROM work_item_acts WHERE work_item_id=%s', w) == 1 and one("SELECT count(*) FROM trigger_error_log WHERE work_item_id=%s", w) >= 1 and one("SELECT situacion FROM v_email_stage_omissions WHERE link_id=%s", l) == 'OMITIDO')

    # --- concurrency, both interleavings
    for first in ('act', 'mail'):
        w, r = matter(); a = connect(); a.autocommit = False; ac = a.cursor()
        if first == 'act':
            act(w, r, cur=ac); second = lambda: mail(w)
        else:
            ac.execute("INSERT INTO work_item_email_links(work_item_id,user_id,organization_id,evidence_subtype,subject,received_at,sender) VALUES(%s,%s,%s,'AUTO_ADMISORIO','Auto admisorio','2026-12-18 12:00+00','a@cendoj.ramajudicial.gov.co')", (w, U, ORG)); second = lambda: act(w, r)
        t = threading.Thread(target=second); t.start(); time.sleep(0.7)
        blocked = t.is_alive(); a.commit(); t.join(10); a.close()
        check(f'concurrent, {first} first: serialised, no lost update', blocked and stage(w) == 'TUTELA_ADMITIDA', (blocked, stage(w)))

    # --- privileges
    def as_user(uid, sql, *a):
        q.execute("SET test.uid=%s", (uid,)); q.execute('SET ROLE authenticated')
        try: q.execute(sql, a or None); return q.fetchone()
        except psycopg2.Error as e: return e.pgcode
        finally: q.execute('RESET ROLE')
    check('owner reads own decisions', as_user(U, 'SELECT count(*)>0 FROM stage_evidence_decisions')[0])
    check('stranger reads none', as_user(OTHER, 'SELECT count(*) FROM stage_evidence_decisions WHERE user_id<>%s', OTHER)[0] == 0)
    check('stranger sees no omissions', as_user(str(uuid.uuid4()), 'SELECT count(*) FROM v_email_stage_omissions')[0] == 0)
    for sql in ["UPDATE stage_evidence_decisions SET status='APPLIED' RETURNING id", f"SELECT evaluate_email_stage_evidence('{l}')", f"SELECT apply_email_evidence_effects('{l}')", f"SELECT reconcile_stage_evidence('{w}')"]:
        check('user cannot run: ' + sql[:45], as_user(U, sql) == '42501')
    print(f'\nPASS {passed} checks')
except BaseException:
    try: q.execute('SELECT trigger_name, error_message FROM trigger_error_log ORDER BY created_at DESC LIMIT 3'); print('trigger_error_log:', q.fetchall())
    except Exception: pass
    raise
finally:
    subprocess.run(['pkill', '-f', tmp + '/d'], check=False); time.sleep(0.5); shutil.rmtree(tmp, ignore_errors=True)
