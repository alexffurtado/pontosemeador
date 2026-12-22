'use strict';

const { sendJson } = require('../httpUtils');
const { withAdmin, withBody } = require('../routeHelpers');
const { Funcionarios, RegistrosPonto } = require('../repository');
const { hashPassword } = require('../auth');
const {
  isValidEmail,
  isValidLogin,
  normalizarLogin,
  isValidHHMM,
  isValidDiasTrabalho,
  isValidDateKey,
  isValidTipoEscala,
  isValidAlmocoMinutos,
  isValidHorariosSemana,
} = require('../validation');
const { relatorioDoFuncionario, periodoPadrao } = require('./relatorioRoutes');
const { localDateBR, localDateKey, calcularCargaEsperadaMinutos } = require('../utils/dateUtils');
const { csvRelatorioDetalhado, pdfRelatorioDetalhado } = require('../utils/relatorioExport');
const { LABELS } = require('../pontoLogic');

function validarDadosFuncionario(body, { exigirSenha }) {
  const erros = [];
  const nome = (body.nome || '').trim();
  const email = (body.email || '').trim();
  if (!nome || nome.length < 2) erros.push('Informe um nome válido.');
  if (!isValidEmail(email)) erros.push('Informe um e-mail válido.');
  if (exigirSenha && (!body.senha || String(body.senha).length < 6)) {
    erros.push('A senha deve ter pelo menos 6 caracteres.');
  }
  // Login é opcional no formulário: se o admin não informar, o sistema gera
  // um automaticamente a partir do primeiro nome (ver Funcionarios.criar).
  const loginBruto = normalizarLogin(body.login || '');
  if (loginBruto && !isValidLogin(loginBruto)) {
    erros.push('Login inválido. Use de 3 a 30 letras minúsculas, números, ponto, traço ou underline, sem espaços.');
  }
  const jornada_entrada = body.jornada_entrada || '08:00';
  const jornada_saida = body.jornada_saida || '18:00';
  if (!isValidHHMM(jornada_entrada)) erros.push('Horário de entrada inválido.');
  if (!isValidHHMM(jornada_saida)) erros.push('Horário de saída inválido.');
  const dias_trabalho = body.dias_trabalho || '1,2,3,4,5';
  if (!isValidDiasTrabalho(dias_trabalho)) erros.push('Dias de trabalho inválidos.');
  const tipoEscalaBruto = isValidTipoEscala(body.tipo_escala) ? body.tipo_escala : 'semanal';
  let escala_data_referencia = null;
  if (tipoEscalaBruto === '12x36') {
    escala_data_referencia = body.escala_data_referencia || '';
    if (!isValidDateKey(escala_data_referencia)) {
      erros.push('Informe uma data de referência válida para a escala 12x36.');
    }
  }
  // Horário personalizado por dia da semana só faz sentido na escala "semanal"
  // (12x36 já define o dia de trabalho por paridade de data, não por dia da semana).
  const horarioPersonalizadoSemana = tipoEscalaBruto === 'semanal' && !!body.horario_personalizado_semana;
  let horariosSemana = null;
  if (horarioPersonalizadoSemana) {
    if (!isValidHorariosSemana(body.horarios_semana)) {
      erros.push('Horários personalizados por dia da semana inválidos. Preencha entrada, saída e almoço para cada dia marcado como "trabalha".');
    } else {
      // A carga de cada dia NUNCA é aceita do cliente: é sempre recalculada
      // aqui a partir de entrada/saída/almoço, pra eliminar o erro clássico
      // de digitar a carga errada (ex.: 08h-18h com 1h de almoço é 9h, não 10h).
      horariosSemana = body.horarios_semana.map((item) => {
        if (!item.ativo) {
          return { dia: item.dia, ativo: false, entrada: null, saida: null, carga_minutos: 0, almoco_minutos: 0, tem_intervalo: true };
        }
        // Permite que um dia específico (ex.: sábado de meio período) não use
        // o intervalo de almoço, mesmo que os outros dias do colaborador usem.
        const temIntervaloDia = item.tem_intervalo !== false;
        const almocoMinDia = temIntervaloDia ? Math.round(Number(item.almoco_minutos) || 0) : 0;
        return {
          dia: item.dia,
          ativo: true,
          entrada: item.entrada,
          saida: item.saida,
          almoco_minutos: almocoMinDia,
          carga_minutos: calcularCargaEsperadaMinutos(item.entrada, item.saida, almocoMinDia),
          tem_intervalo: temIntervaloDia,
        };
      });
    }
  }
  const tolerancia = Number.isFinite(+body.tolerancia_minutos) ? Math.max(0, Math.min(120, +body.tolerancia_minutos)) : 10;
  const temIntervalo = body.tem_intervalo !== false;
  // Duração do almoço padrão (jornada semanal fixa / 12x36). Sem intervalo de
  // almoço configurado pra esse colaborador, o almoço é sempre 0 — não existe
  // o que descontar. A carga diária NUNCA é aceita do cliente: é sempre
  // recalculada aqui a partir de entrada/saída/almoço (o mesmo motivo acima).
  const almocoBruto = body.almoco_padrao_minutos != null ? body.almoco_padrao_minutos : 60;
  let almocoPadraoMinutos = 0;
  if (temIntervalo) {
    if (!isValidAlmocoMinutos(almocoBruto)) {
      erros.push('Duração do almoço inválida.');
    } else {
      almocoPadraoMinutos = Math.round(Number(almocoBruto));
    }
  }
  const carga = calcularCargaEsperadaMinutos(jornada_entrada, jornada_saida, almocoPadraoMinutos);
  const dados = {
    nome,
    email,
    cargo: (body.cargo || '').trim(),
    is_admin: !!body.is_admin,
    ativo: body.ativo !== false,
    jornada_entrada,
    jornada_saida,
    carga_horaria_diaria_minutos: carga,
    almoco_padrao_minutos: almocoPadraoMinutos,
    desconta_almoco_quando_nao_bate: temIntervalo ? !!body.desconta_almoco_quando_nao_bate : false,
    tolerancia_minutos: tolerancia,
    dias_trabalho,
    verificar_atraso: body.verificar_atraso !== false,
    verificar_saida_antecipada: body.verificar_saida_antecipada !== false,
    tem_intervalo: temIntervalo,
    tipo_escala: tipoEscalaBruto,
    escala_data_referencia: tipoEscalaBruto === '12x36' ? escala_data_referencia : null,
    horario_personalizado_semana: horarioPersonalizadoSemana,
    horarios_semana: horarioPersonalizadoSemana ? horariosSemana : null,
  };
  // Só inclui a chave "login" quando o admin realmente informou um valor —
  // do contrário, Funcionarios.criar/atualizar geram ou preservam o login
  // existente automaticamente.
  if (loginBruto) dados.login = loginBruto;
  return { erros, dados };
}

// Verifica se um colaborador tem pelo menos uma marcação no dia local
// indicado (usado pela detecção de grupo A/B do revezamento de sábado).
async function temBatidaNoDia(funcionarioId, dataKey) {
  const inicioUtc = new Date(dataKey + 'T00:00:00.000Z');
  inicioUtc.setUTCDate(inicioUtc.getUTCDate() - 1);
  const fimUtc = new Date(dataKey + 'T23:59:59.999Z');
  fimUtc.setUTCDate(fimUtc.getUTCDate() + 1);
  const registros = await RegistrosPonto.doFuncionarioEntrePeriodo(funcionarioId, inicioUtc.toISOString(), fimUtc.toISOString());
  return registros.some((r) => localDateKey(new Date(r.data_hora_utc)) === dataKey);
}

function register(router) {
  // ---------- Revezamento de sábado (Administrativo): detecção do grupo A/B ----------
  // Olha as batidas reais de um sábado e da segunda seguinte pra sugerir o
  // grupo de cada colaborador em revezamento — nunca decide sozinho, só
  // mostra a sugestão pro admin confirmar (ver PUT .../revezamento-grupo).
  router.get(
    '/api/funcionarios/revezamento/deteccao',
    withAdmin(async ({ res, query }) => {
      const satKey = isValidDateKey(query.satKey) ? query.satKey : '2026-12-19';
      const segKey = isValidDateKey(query.segKey) ? query.segKey : '2026-12-21';
      const todos = await Funcionarios.listarTodos({ incluirInativos: true });
      const candidatos = todos.filter((f) => f.revezamento_sabado_ativo);
      const colaboradores = await Promise.all(
        candidatos.map(async (f) => {
          const [trabalhouSabado, trabalhouSegunda] = await Promise.all([
            temBatidaNoDia(f.id, satKey),
            temBatidaNoDia(f.id, segKey),
          ]);
          let sugestao = 'indefinido';
          if (trabalhouSabado && !trabalhouSegunda) sugestao = 'A';
          else if (!trabalhouSabado && trabalhouSegunda) sugestao = 'B';
          return { funcionario: Funcionarios.publico(f), trabalhouSabado, trabalhouSegunda, sugestao };
        })
      );
      sendJson(res, 200, { satKey, segKey, colaboradores });
    })
  );

  router.put(
    '/api/funcionarios/:id/revezamento-grupo',
    withAdmin(async ({ req, res, params }) => {
      const id = parseInt(params.id, 10);
      const alvo = await Funcionarios.porId(id);
      if (!alvo) return sendJson(res, 404, { erro: 'Colaborador não encontrado.' });
      const body = await withBody(req, res);
      if (!body) return;
      const grupo = body.grupo === 'A' || body.grupo === 'B' ? body.grupo : null;
      if (!grupo) return sendJson(res, 400, { erro: 'Informe um grupo válido (A ou B).' });
      const atualizado = await Funcionarios.salvarGrupoRevezamento(id, grupo);
      sendJson(res, 200, { funcionario: Funcionarios.publico(atualizado) });
    })
  );

  router.get(
    '/api/funcionarios',
    withAdmin(async ({ res, query }) => {
      const incluirInativos = query.incluirInativos !== '0';
      const lista = (await Funcionarios.listarTodos({ incluirInativos })).map(Funcionarios.publico);
      sendJson(res, 200, { funcionarios: lista });
    })
  );

  router.get(
    '/api/funcionarios/:id',
    withAdmin(async ({ res, params }) => {
      const id = parseInt(params.id, 10);
      const alvo = await Funcionarios.porId(id);
      if (!alvo) return sendJson(res, 404, { erro: 'Colaborador não encontrado.' });
      sendJson(res, 200, { funcionario: Funcionarios.publico(alvo) });
    })
  );

  router.post(
    '/api/funcionarios',
    withAdmin(async ({ req, res }) => {
      const body = await withBody(req, res);
      if (!body) return;
      const { erros, dados } = validarDadosFuncionario(body, { exigirSenha: true });
      if (erros.length) return sendJson(res, 400, { erro: erros.join(' ') });
      if (await Funcionarios.porEmail(dados.email)) {
        return sendJson(res, 409, { erro: 'Já existe um colaborador com esse e-mail.' });
      }
      if (dados.login && (await Funcionarios.porLogin(dados.login))) {
        return sendJson(res, 409, { erro: 'Já existe um colaborador com esse login.' });
      }
      const criado = await Funcionarios.criar({ ...dados, senha_hash: hashPassword(body.senha) });
      sendJson(res, 201, { funcionario: Funcionarios.publico(criado) });
    })
  );

  router.put(
    '/api/funcionarios/:id',
    withAdmin(async ({ req, res, params }) => {
      const id = parseInt(params.id, 10);
      const alvo = await Funcionarios.porId(id);
      if (!alvo) return sendJson(res, 404, { erro: 'Colaborador não encontrado.' });
      const body = await withBody(req, res);
      if (!body) return;
      const { erros, dados } = validarDadosFuncionario(body, { exigirSenha: false });
      if (erros.length) return sendJson(res, 400, { erro: erros.join(' ') });
      const outroComEsseEmail = await Funcionarios.porEmail(dados.email);
      if (outroComEsseEmail && outroComEsseEmail.id !== id) {
        return sendJson(res, 409, { erro: 'Já existe um colaborador com esse e-mail.' });
      }
      if (dados.login) {
        const outroComEsseLogin = await Funcionarios.porLogin(dados.login);
        if (outroComEsseLogin && outroComEsseLogin.id !== id) {
          return sendJson(res, 409, { erro: 'Já existe um colaborador com esse login.' });
        }
      }
      // Impede remover o último administrador ativo (o próprio ou rebaixando outro)
      if ((alvo.is_admin && (!dados.is_admin || !dados.ativo)) && (await Funcionarios.contarAdminsAtivos()) <= 1) {
        return sendJson(res, 400, { erro: 'Não é possível remover o último administrador do sistema.' });
      }
      const atualizado = await Funcionarios.atualizar(id, dados);
      sendJson(res, 200, { funcionario: Funcionarios.publico(atualizado) });
    })
  );

  router.put(
    '/api/funcionarios/:id/senha',
    withAdmin(async ({ req, res, params }) => {
      const id = parseInt(params.id, 10);
      const alvo = await Funcionarios.porId(id);
      if (!alvo) return sendJson(res, 404, { erro: 'Colaborador não encontrado.' });
      const body = await withBody(req, res);
      if (!body) return;
      if (!body.novaSenha || String(body.novaSenha).length < 6) {
        return sendJson(res, 400, { erro: 'A nova senha deve ter pelo menos 6 caracteres.' });
      }
      await Funcionarios.atualizarSenha(id, hashPassword(body.novaSenha));
      sendJson(res, 200, { ok: true });
    })
  );

  router.get(
    '/api/funcionarios/:id/relatorio',
    withAdmin(async ({ res, params, query }) => {
      const id = parseInt(params.id, 10);
      const alvo = await Funcionarios.porId(id);
      if (!alvo) return sendJson(res, 404, { erro: 'Colaborador não encontrado.' });
      const { inicio, fim, hojeKey } = periodoPadrao(query);
      const relatorio = await relatorioDoFuncionario(alvo, inicio, fim, hojeKey);
      sendJson(res, 200, { inicio, fim, funcionario: Funcionarios.publico(alvo), ...relatorio });
    })
  );

  router.get(
    '/api/funcionarios/:id/relatorio/exportar',
    withAdmin(async ({ res, params, query }) => {
      const id = parseInt(params.id, 10);
      const alvo = await Funcionarios.porId(id);
      if (!alvo) return sendJson(res, 404, { erro: 'Colaborador não encontrado.' });
      const { inicio, fim, hojeKey } = periodoPadrao(query);
      const { dias, totais } = await relatorioDoFuncionario(alvo, inicio, fim, hojeKey);
      const periodoLabel = `${localDateBR(inicio)} a ${localDateBR(fim)}`;
      const nomeArquivo = `ponto_${alvo.nome.replace(/\s+/g, '_').toLowerCase()}_${inicio}_a_${fim}`;
      if (query.formato === 'pdf') {
        const buffer = pdfRelatorioDetalhado(alvo, dias, totais, periodoLabel);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${nomeArquivo}.pdf"`,
        });
        return res.end(buffer);
      }
      const csv = csvRelatorioDetalhado(alvo, dias, totais);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${nomeArquivo}.csv"`,
      });
      res.end(Buffer.from(csv, 'utf8'));
    })
  );

  // ---------- Correção manual de marcações (admin) ----------
  router.post(
    '/api/funcionarios/:id/registros',
    withAdmin(async ({ req, res, params }) => {
      const id = parseInt(params.id, 10);
      const alvo = await Funcionarios.porId(id);
      if (!alvo) return sendJson(res, 404, { erro: 'Colaborador não encontrado.' });
      const body = await withBody(req, res);
      if (!body) return;
      const { data, hora, tipo, observacao } = body;
      if (!isValidDateKey(data)) return sendJson(res, 400, { erro: 'Data inválida.' });
      if (!isValidHHMM(hora)) return sendJson(res, 400, { erro: 'Horário inválido.' });
      if (!LABELS[tipo]) return sendJson(res, 400, { erro: 'Tipo de marcação inválido.' });
      // Brasil não adota horário de verão desde 2019: America/Sao_Paulo = UTC-03:00 fixo.
      const dataHoraUtc = new Date(`${data}T${hora}:00-03:00`);
      if (Number.isNaN(dataHoraUtc.getTime())) return sendJson(res, 400, { erro: 'Data/hora inválida.' });
      const registro = await RegistrosPonto.criar({
        funcionario_id: id,
        tipo,
        data_hora_utc: dataHoraUtc.toISOString(),
        observacao: (observacao || 'Ajuste manual feito pelo administrador').slice(0, 300),
        editado_por_admin: 1,
      });
      sendJson(res, 201, { registro });
    })
  );

  // Edita uma marcação já existente diretamente (em vez de excluir e recriar).
  // Usado pelo botão de corrigir marcação na tela do colaborador: o admin
  // clica em cima da marcação errada e ajusta data/horário/tipo ali mesmo.
  router.put(
    '/api/registros/:registroId',
    withAdmin(async ({ req, res, params }) => {
      const registroId = parseInt(params.registroId, 10);
      const registro = await RegistrosPonto.porId(registroId);
      if (!registro) return sendJson(res, 404, { erro: 'Registro não encontrado.' });
      const body = await withBody(req, res);
      if (!body) return;
      const { data, hora, tipo, observacao } = body;
      if (!isValidDateKey(data)) return sendJson(res, 400, { erro: 'Data inválida.' });
      if (!isValidHHMM(hora)) return sendJson(res, 400, { erro: 'Horário inválido.' });
      if (!LABELS[tipo]) return sendJson(res, 400, { erro: 'Tipo de marcação inválido.' });
      // Brasil não adota horário de verão desde 2019: America/Sao_Paulo = UTC-03:00 fixo.
      const dataHoraUtc = new Date(`${data}T${hora}:00-03:00`);
      if (Number.isNaN(dataHoraUtc.getTime())) return sendJson(res, 400, { erro: 'Data/hora inválida.' });
      const atualizado = await RegistrosPonto.atualizar(registroId, {
        tipo,
        data_hora_utc: dataHoraUtc.toISOString(),
        observacao: (observacao || 'Corrigido manualmente pelo administrador').slice(0, 300),
        editado_por_admin: true,
      });
      sendJson(res, 200, { registro: atualizado });
    })
  );

  router.delete(
    '/api/registros/:registroId',
    withAdmin(async ({ res, params }) => {
      const registroId = parseInt(params.registroId, 10);
      const registro = await RegistrosPonto.porId(registroId);
      if (!registro) return sendJson(res, 404, { erro: 'Registro não encontrado.' });
      await RegistrosPonto.remover(registroId);
      sendJson(res, 200, { ok: true });
    })
  );
}

module.exports = { register };
