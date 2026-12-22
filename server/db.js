'use strict';

const { Pool } = require('pg');
const config = require('./config');
const { hashPassword } = require('./auth');
const { calcularCargaEsperadaMinutos } = require('./utils/dateUtils');

if (!config.databaseUrl) {
  console.error('----------------------------------------------------');
  console.error('ERRO: a variável de ambiente DATABASE_URL não foi definida.');
  console.error('Configure DATABASE_URL com a connection string do seu banco');
  console.error('Postgres (ex.: criado gratuitamente em https://neon.tech) antes');
  console.error('de iniciar o servidor. Veja o README para o passo a passo.');
  console.error('----------------------------------------------------');
  process.exit(1);
}

// Provedores gratuitos de Postgres (Neon, Supabase, etc.) exigem conexão via
// TLS. rejectUnauthorized:false evita problemas com a cadeia de certificados
// intermediária desses provedores; não é necessário (nem correto) exigir TLS
// para um Postgres local de desenvolvimento.
const usaSslLocal = /localhost|127\.0\.0\.1/.test(config.databaseUrl);

const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: usaSslLocal ? false : { rejectUnauthorized: false },
});

pool.on('error', (err) => {
  console.error('Erro inesperado numa conexão ociosa do pool do Postgres:', err);
});

// --- Migração leve: adiciona colunas novas em bancos já existentes, sem apagar dados ---
async function colunaExiste(tabela, coluna) {
  const { rows } = await pool.query(
    'SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2',
    [tabela, coluna]
  );
  return rows.length > 0;
}

// Gera um "login" curto (ex.: primeiro nome) a partir do nome completo, sem
// acentos/espaços, para servir como identificador de acesso mais fácil que o
// e-mail. Usado tanto no seed do admin quanto na migração de contas antigas.
function slugFromNome(nome) {
  const primeiro = String(nome || '').trim().split(/\s+/)[0] || 'usuario';
  const semAcento = primeiro.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const limpo = semAcento.toLowerCase().replace(/[^a-z0-9]/g, '');
  return limpo || 'usuario';
}

async function criarSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS funcionarios (
      id SERIAL PRIMARY KEY,
      nome TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      login TEXT,
      senha_hash TEXT NOT NULL,
      cargo TEXT DEFAULT '',
      is_admin BOOLEAN NOT NULL DEFAULT FALSE,
      ativo BOOLEAN NOT NULL DEFAULT TRUE,
      jornada_entrada TEXT NOT NULL DEFAULT '08:00',
      jornada_saida TEXT NOT NULL DEFAULT '18:00',
      carga_horaria_diaria_minutos INTEGER NOT NULL DEFAULT 480,
      tolerancia_minutos INTEGER NOT NULL DEFAULT 10,
      dias_trabalho TEXT NOT NULL DEFAULT '1,2,3,4,5',
      verificar_atraso BOOLEAN NOT NULL DEFAULT TRUE,
      verificar_saida_antecipada BOOLEAN NOT NULL DEFAULT TRUE,
      tem_intervalo BOOLEAN NOT NULL DEFAULT TRUE,
      tipo_escala TEXT NOT NULL DEFAULT 'semanal',
      escala_data_referencia TEXT,
      horario_personalizado_semana BOOLEAN NOT NULL DEFAULT FALSE,
      horarios_semana JSONB,
      almoco_padrao_minutos INTEGER NOT NULL DEFAULT 60,
      desconta_almoco_quando_nao_bate BOOLEAN NOT NULL DEFAULT FALSE,
      escala_vigente_desde TEXT,
      revezamento_sabado_ativo BOOLEAN NOT NULL DEFAULT FALSE,
      revezamento_grupo TEXT,
      revezamento_sabado_entrada TEXT DEFAULT '08:00',
      revezamento_sabado_saida TEXT DEFAULT '12:00',
      revezamento_data_referencia TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  if (!(await colunaExiste('funcionarios', 'verificar_atraso'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN verificar_atraso BOOLEAN NOT NULL DEFAULT TRUE');
  }
  if (!(await colunaExiste('funcionarios', 'verificar_saida_antecipada'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN verificar_saida_antecipada BOOLEAN NOT NULL DEFAULT TRUE');
  }
  if (!(await colunaExiste('funcionarios', 'login'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN login TEXT');
  }
  if (!(await colunaExiste('funcionarios', 'tem_intervalo'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN tem_intervalo BOOLEAN NOT NULL DEFAULT TRUE');
  }
  if (!(await colunaExiste('funcionarios', 'tipo_escala'))) {
    await pool.query("ALTER TABLE funcionarios ADD COLUMN tipo_escala TEXT NOT NULL DEFAULT 'semanal'");
  }
  if (!(await colunaExiste('funcionarios', 'escala_data_referencia'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN escala_data_referencia TEXT');
  }
  if (!(await colunaExiste('funcionarios', 'horario_personalizado_semana'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN horario_personalizado_semana BOOLEAN NOT NULL DEFAULT FALSE');
  }
  if (!(await colunaExiste('funcionarios', 'horarios_semana'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN horarios_semana JSONB');
  }
  if (!(await colunaExiste('funcionarios', 'desconta_almoco_quando_nao_bate'))) {
    await pool.query(
      'ALTER TABLE funcionarios ADD COLUMN desconta_almoco_quando_nao_bate BOOLEAN NOT NULL DEFAULT FALSE'
    );
  }
  if (!(await colunaExiste('funcionarios', 'almoco_padrao_minutos'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN almoco_padrao_minutos INTEGER NOT NULL DEFAULT 60');
    // Backfill (roda só nesse momento, uma única vez): deriva o almoço padrão
    // de cada colaborador já cadastrado a partir da carga horária ATUAL dele,
    // de forma que a carga recalculada automaticamente a partir de agora (ver
    // calcularCargaEsperadaMinutos / funcionarioRoutes.js) reproduza EXATAMENTE
    // o mesmo valor que já estava configurado — ninguém tem o cálculo de horas
    // alterado por essa migração. Só muda de fato quando o administrador abrir
    // e salvar o colaborador pela nova tela (aí sim o almoço passa a ser
    // explícito e a carga some automaticamente).
    const { rows: existentes } = await pool.query(
      'SELECT id, jornada_entrada, jornada_saida, carga_horaria_diaria_minutos FROM funcionarios'
    );
    for (const row of existentes) {
      const [eh, em] = String(row.jornada_entrada || '08:00').split(':').map((n) => parseInt(n, 10) || 0);
      const [sh, sm] = String(row.jornada_saida || '18:00').split(':').map((n) => parseInt(n, 10) || 0);
      let span = sh * 60 + sm - (eh * 60 + em);
      if (span <= 0) span += 24 * 60;
      const almocoDerivado = Math.max(0, Math.min(720, span - (row.carga_horaria_diaria_minutos || 480)));
      await pool.query('UPDATE funcionarios SET almoco_padrao_minutos = $1 WHERE id = $2', [almocoDerivado, row.id]);
    }
  }

  // --- Mecanismo de histórico de escala (vigência por data), introduzido com
  // a mudança de escalas de 16/12/2026: permite que um colaborador tenha uma
  // configuração de horário diferente ANTES de uma certa data (preservada em
  // escalas_historico) e outra a partir dela (a própria linha de funcionarios,
  // que sempre representa "hoje em diante"). Colaborador com
  // escala_vigente_desde NULL nunca foi tocado por essa migração: o
  // comportamento dele é exatamente o mesmo de antes (igual não existisse essa
  // coluna) — ver calcularRelatorio em server/utils/relatorioUtils.js.
  if (!(await colunaExiste('funcionarios', 'escala_vigente_desde'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN escala_vigente_desde TEXT');
  }
  // Revezamento de sábado (Administrativo): dois grupos se revezam — quem
  // trabalha no sábado folga na segunda seguinte, e vice-versa.
  // revezamento_data_referencia é um sábado conhecido em que o Grupo A
  // trabalha; revezamento_grupo diz a qual grupo ('A'/'B') o colaborador
  // pertence (fica NULL até o admin confirmar pela tela de detecção).
  if (!(await colunaExiste('funcionarios', 'revezamento_sabado_ativo'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN revezamento_sabado_ativo BOOLEAN NOT NULL DEFAULT FALSE');
  }
  if (!(await colunaExiste('funcionarios', 'revezamento_grupo'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN revezamento_grupo TEXT');
  }
  if (!(await colunaExiste('funcionarios', 'revezamento_sabado_entrada'))) {
    await pool.query("ALTER TABLE funcionarios ADD COLUMN revezamento_sabado_entrada TEXT DEFAULT '08:00'");
  }
  if (!(await colunaExiste('funcionarios', 'revezamento_sabado_saida'))) {
    await pool.query("ALTER TABLE funcionarios ADD COLUMN revezamento_sabado_saida TEXT DEFAULT '12:00'");
  }
  if (!(await colunaExiste('funcionarios', 'revezamento_data_referencia'))) {
    await pool.query('ALTER TABLE funcionarios ADD COLUMN revezamento_data_referencia TEXT');
  }

  // Preenche o "login" para contas criadas antes dessa versão (que só tinham
  // e-mail). Gera a partir do primeiro nome, evitando colisão com logins já
  // existentes.
  const { rows: semLogin } = await pool.query(
    'SELECT id, nome FROM funcionarios WHERE login IS NULL ORDER BY id ASC'
  );
  if (semLogin.length) {
    const { rows: existentes } = await pool.query('SELECT login FROM funcionarios WHERE login IS NOT NULL');
    const loginsUsados = new Set(existentes.map((r) => r.login));
    for (const row of semLogin) {
      const base = slugFromNome(row.nome);
      let candidato = base;
      let sufixo = 2;
      while (loginsUsados.has(candidato)) {
        candidato = `${base}${sufixo}`;
        sufixo += 1;
      }
      loginsUsados.add(candidato);
      await pool.query('UPDATE funcionarios SET login = $1 WHERE id = $2', [candidato, row.id]);
    }
  }

  // Garante unicidade do login daqui pra frente (idempotente a cada subida).
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_funcionarios_login ON funcionarios (login)');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS registros_ponto (
      id SERIAL PRIMARY KEY,
      funcionario_id INTEGER NOT NULL REFERENCES funcionarios(id) ON DELETE CASCADE,
      tipo TEXT NOT NULL CHECK (tipo IN ('entrada','saida_intervalo','retorno_intervalo','saida')),
      data_hora_utc TEXT NOT NULL,
      observacao TEXT DEFAULT '',
      editado_por_admin BOOLEAN NOT NULL DEFAULT FALSE,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_registros_funcionario_data
    ON registros_ponto (funcionario_id, data_hora_utc);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS justificativas (
      id SERIAL PRIMARY KEY,
      funcionario_id INTEGER NOT NULL REFERENCES funcionarios(id) ON DELETE CASCADE,
      data_referencia TEXT NOT NULL,
      tipo TEXT NOT NULL DEFAULT 'outro',
      descricao TEXT NOT NULL,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_justificativas_funcionario
    ON justificativas (funcionario_id, data_referencia DESC);
  `);

  // Calendário único de feriados, válido pra todos os colaboradores. Num dia
  // marcado como feriado, a meta de horas vira zero (como um dia de folga) e
  // tudo que for trabalhado conta como hora extra — ver configDoDia() em
  // server/utils/relatorioUtils.js.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS feriados (
      id SERIAL PRIMARY KEY,
      data TEXT NOT NULL UNIQUE,
      descricao TEXT NOT NULL DEFAULT '',
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  // Feriados de fim de ano 2026/2027 (parte da mudança de escala de
  // 16/12/2026). ON CONFLICT DO NOTHING: se o admin já tiver cadastrado essas
  // datas manualmente pela tela de Feriados, não duplica nem sobrescreve.
  await pool.query(
    `INSERT INTO feriados (data, descricao) VALUES ($1, $2), ($3, $4) ON CONFLICT (data) DO NOTHING`,
    ['2026-12-25', 'Natal', '2027-01-01', 'Confraternização Universal']
  );

  // Guarda, para cada colaborador, a escala que valia ANTES da data de corte
  // (vale_ate) — uma cópia completa das colunas que definem horário/escala no
  // momento em que a migração rodou. Nunca é alterada depois de criada: é o
  // "congelamento" da escala antiga, usada por calcularRelatorio() para datas
  // anteriores a funcionarios.escala_vigente_desde.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS escalas_historico (
      id SERIAL PRIMARY KEY,
      funcionario_id INTEGER NOT NULL REFERENCES funcionarios(id) ON DELETE CASCADE,
      vale_ate TEXT NOT NULL,
      jornada_entrada TEXT NOT NULL DEFAULT '08:00',
      jornada_saida TEXT NOT NULL DEFAULT '18:00',
      carga_horaria_diaria_minutos INTEGER NOT NULL DEFAULT 480,
      tolerancia_minutos INTEGER NOT NULL DEFAULT 10,
      dias_trabalho TEXT NOT NULL DEFAULT '1,2,3,4,5',
      verificar_atraso BOOLEAN NOT NULL DEFAULT TRUE,
      verificar_saida_antecipada BOOLEAN NOT NULL DEFAULT TRUE,
      tem_intervalo BOOLEAN NOT NULL DEFAULT TRUE,
      tipo_escala TEXT NOT NULL DEFAULT 'semanal',
      escala_data_referencia TEXT,
      horario_personalizado_semana BOOLEAN NOT NULL DEFAULT FALSE,
      horarios_semana JSONB,
      almoco_padrao_minutos INTEGER NOT NULL DEFAULT 60,
      desconta_almoco_quando_nao_bate BOOLEAN NOT NULL DEFAULT FALSE,
      revezamento_sabado_ativo BOOLEAN NOT NULL DEFAULT FALSE,
      revezamento_grupo TEXT,
      revezamento_sabado_entrada TEXT DEFAULT '08:00',
      revezamento_sabado_saida TEXT DEFAULT '12:00',
      revezamento_data_referencia TEXT,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_escalas_historico_funcionario
    ON escalas_historico (funcionario_id, vale_ate ASC);
  `);
}

// --- Migração de dados (não apenas de schema): aplica, uma única vez por
// colaborador, a nova escala combinada em 13/08/2026 com início em
// 16/12/2026. Para cada colaborador afetado: (1) grava a escala ATUAL dele
// (capturada automaticamente, nunca digitada à mão) em escalas_historico com
// vale_ate = véspera do início da nova escala; (2) só então atualiza a linha
// viva de funcionarios para a nova escala e marca escala_vigente_desde. É
// seguro chamar isso em toda subida do servidor: cada colaborador só é
// tocado uma vez (guarda: escala_vigente_desde IS NULL), então rodar de novo
// não duplica histórico nem reaplica a escala nova por cima dela mesma.
async function aplicarEscalaDezembro2026() {
  const VALE_ATE_ESCALA_ANTIGA = '2026-12-15';
  const INICIO_ESCALA_NOVA = '2026-12-16';

  async function buscarPorPrimeiroNome(nomes) {
    const { rows } = await pool.query(
      `SELECT * FROM funcionarios WHERE LOWER(TRIM(SPLIT_PART(nome, ' ', 1))) = ANY($1::text[])`,
      [nomes.map((n) => n.toLowerCase())]
    );
    return rows;
  }

  async function capturarHistoricoEAplicar(funcionario, novaEscala) {
    if (funcionario.escala_vigente_desde) return; // já migrado — não faz nada de novo
    await pool.query(
      `INSERT INTO escalas_historico
        (funcionario_id, vale_ate, jornada_entrada, jornada_saida, carga_horaria_diaria_minutos,
         tolerancia_minutos, dias_trabalho, verificar_atraso, verificar_saida_antecipada, tem_intervalo,
         tipo_escala, escala_data_referencia, horario_personalizado_semana, horarios_semana,
         almoco_padrao_minutos, desconta_almoco_quando_nao_bate,
         revezamento_sabado_ativo, revezamento_grupo, revezamento_sabado_entrada, revezamento_sabado_saida, revezamento_data_referencia)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        funcionario.id,
        VALE_ATE_ESCALA_ANTIGA,
        funcionario.jornada_entrada,
        funcionario.jornada_saida,
        funcionario.carga_horaria_diaria_minutos,
        funcionario.tolerancia_minutos,
        funcionario.dias_trabalho,
        funcionario.verificar_atraso,
        funcionario.verificar_saida_antecipada,
        funcionario.tem_intervalo,
        funcionario.tipo_escala,
        funcionario.escala_data_referencia,
        funcionario.horario_personalizado_semana,
        funcionario.horarios_semana ? JSON.stringify(funcionario.horarios_semana) : null,
        funcionario.almoco_padrao_minutos,
        funcionario.desconta_almoco_quando_nao_bate,
        funcionario.revezamento_sabado_ativo,
        funcionario.revezamento_grupo,
        funcionario.revezamento_sabado_entrada,
        funcionario.revezamento_sabado_saida,
        funcionario.revezamento_data_referencia,
      ]
    );

    await pool.query(
      `UPDATE funcionarios SET
        jornada_entrada = $1,
        jornada_saida = $2,
        carga_horaria_diaria_minutos = $3,
        dias_trabalho = $4,
        tipo_escala = $5,
        escala_data_referencia = $6,
        horario_personalizado_semana = $7,
        horarios_semana = $8,
        almoco_padrao_minutos = $9,
        desconta_almoco_quando_nao_bate = $10,
        revezamento_sabado_ativo = $11,
        revezamento_grupo = $12,
        revezamento_sabado_entrada = $13,
        revezamento_sabado_saida = $14,
        revezamento_data_referencia = $15,
        escala_vigente_desde = $16
      WHERE id = $17`,
      [
        novaEscala.jornada_entrada,
        novaEscala.jornada_saida,
        novaEscala.carga_horaria_diaria_minutos,
        novaEscala.dias_trabalho,
        novaEscala.tipo_escala,
        novaEscala.escala_data_referencia,
        !!novaEscala.horario_personalizado_semana,
        novaEscala.horarios_semana ? JSON.stringify(novaEscala.horarios_semana) : null,
        novaEscala.almoco_padrao_minutos,
        !!novaEscala.desconta_almoco_quando_nao_bate,
        !!novaEscala.revezamento_sabado_ativo,
        novaEscala.revezamento_grupo || null,
        novaEscala.revezamento_sabado_entrada || null,
        novaEscala.revezamento_sabado_saida || null,
        novaEscala.revezamento_data_referencia || null,
        INICIO_ESCALA_NOVA,
        funcionario.id,
      ]
    );
  }

  // Dia sem intervalo de almoço, pronto pro formato de horarios_semana.
  function diaPersonalizado(entrada, saida, ativo) {
    if (!ativo) {
      return { ativo: false, entrada: null, saida: null, almoco_minutos: 0, carga_minutos: 0, tem_intervalo: true };
    }
    return {
      ativo: true,
      entrada,
      saida,
      almoco_minutos: 0,
      carga_minutos: calcularCargaEsperadaMinutos(entrada, saida, 0),
      tem_intervalo: false,
    };
  }

  // --- Administrativo: Daiana, Dayane, Fabiana, Larissa, Luana ---
  // Mon-Fri 08h-18h com 1h36 (96min) de almoço; sábado em revezamento entre
  // dois grupos (8h-12h), com a segunda-feira seguinte de folga pra quem
  // trabalhou no sábado. O grupo (A/B) de cada um fica em branco aqui — é
  // confirmado pelo admin na tela de detecção, a partir das batidas reais de
  // 19/12 e 21/12 (ver GET /api/funcionarios/revezamento/deteccao).
  const administrativo = await buscarPorPrimeiroNome(['Daiana', 'Dayane', 'Fabiana', 'Larissa', 'Luana']);
  for (const f of administrativo) {
    const almoco = 96;
    await capturarHistoricoEAplicar(f, {
      jornada_entrada: '08:00',
      jornada_saida: '18:00',
      carga_horaria_diaria_minutos: calcularCargaEsperadaMinutos('08:00', '18:00', almoco),
      dias_trabalho: '1,2,3,4,5',
      tipo_escala: 'semanal',
      escala_data_referencia: null,
      horario_personalizado_semana: false,
      horarios_semana: null,
      almoco_padrao_minutos: almoco,
      desconta_almoco_quando_nao_bate: f.desconta_almoco_quando_nao_bate,
      revezamento_sabado_ativo: true,
      revezamento_grupo: null,
      revezamento_sabado_entrada: '08:00',
      revezamento_sabado_saida: '12:00',
      revezamento_data_referencia: '2026-12-19', // sábado conhecido do Grupo A
    });
  }

  // --- Cobrança: Lucas, Cristiano, Luiz ---
  // Mon-Fri 08h-18h com 1h36 de almoço; folga sáb+dom (escala semanal comum,
  // nenhum código novo precisa existir pra isso).
  const cobranca = await buscarPorPrimeiroNome(['Lucas', 'Cristiano', 'Luiz']);
  for (const f of cobranca) {
    const almoco = 96;
    await capturarHistoricoEAplicar(f, {
      jornada_entrada: '08:00',
      jornada_saida: '18:00',
      carga_horaria_diaria_minutos: calcularCargaEsperadaMinutos('08:00', '18:00', almoco),
      dias_trabalho: '1,2,3,4,5',
      tipo_escala: 'semanal',
      escala_data_referencia: null,
      horario_personalizado_semana: false,
      horarios_semana: null,
      almoco_padrao_minutos: almoco,
      desconta_almoco_quando_nao_bate: f.desconta_almoco_quando_nao_bate,
    });
  }

  // --- Milene --- Ter-Sex 14h-18h, Sáb 8h-12h, sem intervalo, folga dom+seg.
  const [milene] = await buscarPorPrimeiroNome(['Milene']);
  if (milene) {
    const horariosSemana = [
      { dia: 0, ...diaPersonalizado(null, null, false) },
      { dia: 1, ...diaPersonalizado(null, null, false) },
      { dia: 2, ...diaPersonalizado('14:00', '18:00', true) },
      { dia: 3, ...diaPersonalizado('14:00', '18:00', true) },
      { dia: 4, ...diaPersonalizado('14:00', '18:00', true) },
      { dia: 5, ...diaPersonalizado('14:00', '18:00', true) },
      { dia: 6, ...diaPersonalizado('08:00', '12:00', true) },
    ];
    await capturarHistoricoEAplicar(milene, {
      jornada_entrada: milene.jornada_entrada,
      jornada_saida: milene.jornada_saida,
      carga_horaria_diaria_minutos: milene.carga_horaria_diaria_minutos,
      dias_trabalho: milene.dias_trabalho,
      tipo_escala: 'semanal',
      escala_data_referencia: null,
      horario_personalizado_semana: true,
      horarios_semana: horariosSemana,
      almoco_padrao_minutos: milene.almoco_padrao_minutos,
      desconta_almoco_quando_nao_bate: milene.desconta_almoco_quando_nao_bate,
    });
  }

  // --- Valdecir (PROVISÓRIO — faltam definir intervalos, folga periódica de
  // domingo e redução do turno de 12h de domingo, conforme avisado ao admin).
  // Seg/Qua/Sex 14h-20h, Sáb 12h-20h, Dom 8h-20h, folga ter+qui, sem intervalo.
  const [valdecir] = await buscarPorPrimeiroNome(['Valdecir']);
  if (valdecir) {
    // dia: 0=domingo, 1=segunda, 2=terça, 3=quarta, 4=quinta, 5=sexta, 6=sábado.
    const horariosSemana = [
      { dia: 0, ...diaPersonalizado('08:00', '20:00', true) }, // domingo
      { dia: 1, ...diaPersonalizado('14:00', '20:00', true) }, // segunda
      { dia: 2, ...diaPersonalizado(null, null, false) }, // terça (folga)
      { dia: 3, ...diaPersonalizado('14:00', '20:00', true) }, // quarta
      { dia: 4, ...diaPersonalizado(null, null, false) }, // quinta (folga)
      { dia: 5, ...diaPersonalizado('14:00', '20:00', true) }, // sexta
      { dia: 6, ...diaPersonalizado('12:00', '20:00', true) }, // sábado
    ];
    await capturarHistoricoEAplicar(valdecir, {
      jornada_entrada: valdecir.jornada_entrada,
      jornada_saida: valdecir.jornada_saida,
      carga_horaria_diaria_minutos: valdecir.carga_horaria_diaria_minutos,
      dias_trabalho: valdecir.dias_trabalho,
      tipo_escala: 'semanal',
      escala_data_referencia: null,
      horario_personalizado_semana: true,
      horarios_semana: horariosSemana,
      almoco_padrao_minutos: valdecir.almoco_padrao_minutos,
      desconta_almoco_quando_nao_bate: valdecir.desconta_almoco_quando_nao_bate,
    });
  }

  // --- Plantão noturno: todo mundo em escala 12x36 muda só o horário de
  // relógio (20h-8h); a sequência de dias de plantão (escala_data_referencia)
  // é preservada intacta, como pedido ("manter a sequência atual de
  // plantonistas e mudar só o horário").
  const { rows: plantonistas } = await pool.query("SELECT * FROM funcionarios WHERE tipo_escala = '12x36'");
  for (const f of plantonistas) {
    await capturarHistoricoEAplicar(f, {
      jornada_entrada: '20:00',
      jornada_saida: '08:00',
      carga_horaria_diaria_minutos: calcularCargaEsperadaMinutos('20:00', '08:00', f.almoco_padrao_minutos),
      dias_trabalho: f.dias_trabalho,
      tipo_escala: '12x36',
      escala_data_referencia: f.escala_data_referencia,
      horario_personalizado_semana: false,
      horarios_semana: null,
      almoco_padrao_minutos: f.almoco_padrao_minutos,
      desconta_almoco_quando_nao_bate: f.desconta_almoco_quando_nao_bate,
    });
  }
}

// --- Seed do administrador padrão, caso ainda não exista nenhum usuário ---
async function seedAdmin() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS total FROM funcionarios');
  if (rows[0].total > 0) return;
  const { nome, email, senha } = config.adminSeed;
  const senha_hash = hashPassword(senha);
  const login = slugFromNome(nome);
  await pool.query(
    `INSERT INTO funcionarios
      (nome, email, login, senha_hash, cargo, is_admin, ativo, jornada_entrada, jornada_saida, carga_horaria_diaria_minutos, tolerancia_minutos, dias_trabalho)
     VALUES ($1, $2, $3, $4, $5, TRUE, TRUE, '08:00', '18:00', 480, 10, '1,2,3,4,5')`,
    [nome, email, login, senha_hash, 'Administrador']
  );
  console.log('----------------------------------------------------');
  console.log('Usuário administrador criado automaticamente:');
  console.log('  Login : ' + login);
  console.log('  E-mail: ' + email);
  console.log('  Senha : ' + senha);
  console.log('  (troque a senha assim que possível em "Meu perfil")');
  console.log('----------------------------------------------------');
}

// initDb() é chamada uma vez, na subida do servidor (ver server.js), antes de
// aceitar requisições. É seguro chamá-la mais de uma vez (idempotente).
let initPromise = null;
function initDb() {
  if (!initPromise) {
    initPromise = (async () => {
      await criarSchema();
      await aplicarEscalaDezembro2026();
      await seedAdmin();
    })().catch((err) => {
      initPromise = null; // permite tentar novamente numa próxima chamada
      throw err;
    });
  }
  return initPromise;
}

module.exports = { pool, initDb };
