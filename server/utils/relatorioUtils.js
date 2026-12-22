'use strict';

const {
  localDateKey,
  localTimeStr,
  dateKeyRange,
  weekdayOfDateKey,
  parseHHMM,
  minutesDiff,
  diasEntreDateKeys,
  addDiasDateKey,
  calcularCargaEsperadaMinutos,
} = require('./dateUtils');

const TIPO_ENTRADA_EVENTOS = new Set(['entrada', 'retorno_intervalo']);
const TIPO_SAIDA_EVENTOS = new Set(['saida_intervalo', 'saida']);

// Toques feitos a poucos minutos um do outro geralmente são o colaborador
// corrigindo na hora um toque errado (ex.: apertou "saída (intervalo)" por
// engano e, um minuto depois, bateu "saída" de verdade) — nesses casos não
// faz sentido marcar o dia como "incompleto" por causa da marcação redundante.
const LIMIAR_CORRECAO_MS = 5 * 60 * 1000; // 5 minutos

const TIPO_LABEL = {
  entrada: 'Entrada',
  saida_intervalo: 'Saída (intervalo)',
  retorno_intervalo: 'Retorno (intervalo)',
  saida: 'Saída',
};

/**
 * Emparelha entradas/saídas em sessões de trabalho percorrendo TODA a lista de
 * registros em ordem cronológica (não dia a dia). Isso garante que plantões que
 * atravessam a meia-noite (ex.: chamado às 22h, atendimento até 1h do dia seguinte)
 * sejam contabilizados corretamente como uma única sessão, em vez de aparecerem
 * como duas marcações "quebradas" em dias diferentes.
 *
 * Cada sessão fechada é atribuída ao dia (fuso local) em que ELA COMEÇOU — convenção
 * comum em escalas de plantão/sobreaviso no Brasil.
 */
function montarSessoes(registrosOrdenados, hojeKey) {
  const sessoes = []; // { inicio, fim, minutos, diaInicio, fimId }
  const diasInconsistentes = new Set();
  let aberto = null;
  let ultimoEvento = null; // evento anterior (qualquer tipo), so pra detectar toque duplicado por engano
  // Guarda o tipo do último evento de cada dia (a lista já vem ordenada
  // cronologicamente, então a última escrita por dia é sempre o evento mais
  // recente daquele dia).
  const ultimoEventoPorDia = new Map();

  for (const ev of registrosOrdenados) {
    ultimoEventoPorDia.set(localDateKey(ev.dt), ev.tipo);
    const provavelCorrecao = !!ultimoEvento && ev.dt - ultimoEvento.dt <= LIMIAR_CORRECAO_MS;
    if (TIPO_ENTRADA_EVENTOS.has(ev.tipo)) {
      if (aberto && !provavelCorrecao) {
        // duas entradas seguidas sem saída no meio: marca o dia da entrada anterior
        diasInconsistentes.add(localDateKey(aberto));
      }
      aberto = ev.dt;
    } else if (TIPO_SAIDA_EVENTOS.has(ev.tipo)) {
      if (!aberto) {
        if (!provavelCorrecao) {
          diasInconsistentes.add(localDateKey(ev.dt)); // saída sem entrada correspondente
        }
      } else {
        const diaInicio = localDateKey(aberto);
        sessoes.push({ inicio: aberto, fim: ev.dt, minutos: minutesDiff(aberto, ev.dt), diaInicio, fimId: ev.id });
        aberto = null;
      }
    }
    ultimoEvento = ev;
  }
  if (aberto && localDateKey(aberto) !== hojeKey) {
    // sessão aberta que não é a de hoje: esqueceram de bater a última saída
    diasInconsistentes.add(localDateKey(aberto));
  }

  // Dia que terminou "no meio do almoço": bateu entrada e saída (intervalo),
  // mas nunca bateu o retorno nem a saída final. A sessão da manhã já fecha
  // normalmente (par entrada -> saida_intervalo), então "aberto" fica nulo e o
  // caso acima não pega isso — precisa olhar especificamente qual foi o
  // último evento de cada dia já encerrado.
  for (const [dia, tipo] of ultimoEventoPorDia) {
    if (dia !== hojeKey && tipo === 'saida_intervalo') {
      diasInconsistentes.add(dia);
    }
  }

  return { sessoes, diasInconsistentes };
}

/**
 * Calcula, para um funcionário, o relatório diário dentro de um intervalo de datas.
 * @param {object} funcionario registro da tabela funcionarios
 * @param {Array} registros lista de registros_ponto (já filtrados para esse funcionário, ordenados por data_hora_utc)
 * @param {string} inicioKey YYYY-MM-DD
 * @param {string} fimKey YYYY-MM-DD
 * @param {string} hojeKey YYYY-MM-DD (data atual, para não marcar falta em dias futuros/dia corrente incompleto)
 * @param {Set<string>} [feriados] datas (YYYY-MM-DD) de feriados — calendário
 *   único, vale pra qualquer colaborador. Num feriado a meta de horas vira
 *   zero (como um dia de folga) e tudo que for trabalhado conta como extra,
 *   mesmo que o dia caia dentro do expediente normal ou da escala 12x36.
 * @param {Array} [escalasHistorico] linhas de escalas_historico desse
 *   funcionário (qualquer ordem), usadas para datas ANTERIORES a
 *   funcionario.escala_vigente_desde. Quando o funcionário nunca foi tocado
 *   pela migração de escala (escala_vigente_desde NULL), esse parâmetro é
 *   irrelevante: toda data usa a própria linha de funcionarios, exatamente
 *   como antes dessa funcionalidade existir.
 */
function calcularRelatorio(funcionario, registros, inicioKey, fimKey, hojeKey, feriados = new Set(), escalasHistorico = []) {
  // Constrói, a partir de uma "fonte" de configuração de escala (a própria
  // linha de funcionarios, ou uma linha histórica de escalas_historico), tudo
  // que configDoDia() precisa pra resolver um dia — sem repetir esse trabalho
  // a cada dia do período (memoizado por fonte, ver contextoDe() abaixo).
  function construirContextoEscala(fonte) {
    const diasTrabalho = new Set(
      String(fonte.dias_trabalho || '1,2,3,4,5')
        .split(',')
        .map((s) => parseInt(s.trim(), 10))
    );
    // Escala 12x36 (plantonistas): o dia de trabalho não segue um dia fixo da
    // semana, ele alterna a cada dia corrido a partir de uma data de
    // referência conhecida (paridade par/ímpar da diferença de dias).
    const escala12x36 = fonte.tipo_escala === '12x36' && !!fonte.escala_data_referencia;

    // Horário personalizado por dia da semana: cada dia (0=domingo..6=sábado)
    // tem seu próprio horário esperado e pode ser folga independente dos
    // demais. Só se aplica à escala "semanal".
    const horarioPersonalizado =
      !escala12x36 && !!fonte.horario_personalizado_semana && Array.isArray(fonte.horarios_semana);
    const horariosPorDiaSemana = new Map();
    if (horarioPersonalizado) {
      for (const cfg of fonte.horarios_semana) {
        horariosPorDiaSemana.set(cfg.dia, cfg);
      }
    }

    // Revezamento de sábado (ex.: Administrativo): dois grupos (A/B) se
    // revezam no sábado (meio período), e quem trabalha no sábado folga na
    // segunda seguinte. Só vale quando o grupo do colaborador já foi
    // confirmado (revezamento_grupo preenchido) — sem isso não dá pra saber
    // se um sábado/segunda específico é dia útil ou folga dele.
    const revezamentoSabadoAtivo =
      !escala12x36 &&
      !horarioPersonalizado &&
      !!fonte.revezamento_sabado_ativo &&
      !!fonte.revezamento_data_referencia &&
      (fonte.revezamento_grupo === 'A' || fonte.revezamento_grupo === 'B');

    const jornadaPadrao = {
      entradaEsperadaMin: parseHHMM(fonte.jornada_entrada),
      saidaEsperadaMin: parseHHMM(fonte.jornada_saida),
      cargaEsperadaMin: fonte.carga_horaria_diaria_minutos || 480,
      almocoPadraoMin: Math.max(0, Math.round(Number(fonte.almoco_padrao_minutos) || 0)),
    };

    return { fonte, diasTrabalho, escala12x36, horarioPersonalizado, horariosPorDiaSemana, revezamentoSabadoAtivo, jornadaPadrao };
  }

  const contextoCache = new Map();
  function contextoDe(fonte) {
    if (!contextoCache.has(fonte)) contextoCache.set(fonte, construirContextoEscala(fonte));
    return contextoCache.get(fonte);
  }

  // Escolhe, pra uma data específica, qual configuração de escala vale: a
  // própria linha de funcionarios ("hoje em diante", sempre) ou — quando a
  // data é anterior a escala_vigente_desde — a linha histórica cujo vale_ate
  // ainda cobre essa data (a de menor vale_ate que seja >= dataKey, o que
  // também já cobre o caso de múltiplos períodos históricos sequenciais).
  const historicoOrdenado = [...escalasHistorico].sort((a, b) => (a.vale_ate < b.vale_ate ? -1 : a.vale_ate > b.vale_ate ? 1 : 0));
  function resolverFonte(dataKey) {
    if (funcionario.escala_vigente_desde && dataKey < funcionario.escala_vigente_desde) {
      for (const h of historicoOrdenado) {
        if (dataKey <= h.vale_ate) return h;
      }
      // Nenhum histórico cobre essa data (não deveria acontecer com a
      // migração feita corretamente) — usa a escala atual como último
      // recurso, em vez de quebrar o relatório.
      return funcionario;
    }
    return funcionario;
  }

  // Dado um sábado (dataKey), diz qual grupo ('A' ou 'B') trabalha nesse
  // sábado especificamente, a partir da paridade de semanas desde
  // revezamento_data_referencia (que é sempre um sábado do Grupo A).
  function grupoQueTrabalhaNoSabado(fonte, sabadoKey) {
    const semanas = Math.round(diasEntreDateKeys(fonte.revezamento_data_referencia, sabadoKey) / 7);
    const paridade = ((semanas % 2) + 2) % 2;
    return paridade === 0 ? 'A' : 'B';
  }

  // Retorna, para uma data específica, se é dia de trabalho e qual o
  // horário/carga/almoço esperados naquele dia — cobre as 4 formas de escala
  // (semanal fixa, personalizada por dia da semana, 12x36, revezamento de
  // sábado), já resolvendo primeiro qual "fonte" (atual ou histórica) vale
  // pra essa data.
  function configDoDia(dataKey, weekday) {
    const fonte = resolverFonte(dataKey);
    const ctx = contextoDe(fonte);
    if (ctx.horarioPersonalizado) {
      const cfg = ctx.horariosPorDiaSemana.get(weekday);
      if (!cfg || !cfg.ativo) {
        return { ehDiaUtil: false, entradaEsperadaMin: 0, saidaEsperadaMin: 0, cargaEsperadaMin: 0, almocoPadraoMin: 0, fonte };
      }
      const entradaEsperadaMin = parseHHMM(cfg.entrada);
      const saidaEsperadaMin = parseHHMM(cfg.saida);
      const cargaEsperadaMin = cfg.carga_minutos || 0;
      let almocoPadraoMin;
      if (cfg.almoco_minutos != null) {
        almocoPadraoMin = Math.max(0, Math.round(Number(cfg.almoco_minutos) || 0));
      } else {
        // Configuração salva antes da duração de almoço existir como campo
        // explícito: deriva a partir da carga já configurada, pra manter o
        // cálculo de horas idêntico ao de antes até o admin reabrir e salvar
        // esse colaborador pela tela nova.
        let span = saidaEsperadaMin - entradaEsperadaMin;
        if (span <= 0) span += 24 * 60;
        almocoPadraoMin = Math.max(0, span - cargaEsperadaMin);
      }
      return { ehDiaUtil: true, entradaEsperadaMin, saidaEsperadaMin, cargaEsperadaMin, almocoPadraoMin, fonte };
    }
    if (ctx.escala12x36) {
      const diff = diasEntreDateKeys(fonte.escala_data_referencia, dataKey);
      return { ehDiaUtil: Math.abs(diff) % 2 === 0, ...ctx.jornadaPadrao, fonte };
    }
    if (ctx.revezamentoSabadoAtivo) {
      if (weekday === 0) {
        // Domingo: sempre folga.
        return { ehDiaUtil: false, entradaEsperadaMin: 0, saidaEsperadaMin: 0, cargaEsperadaMin: 0, almocoPadraoMin: 0, fonte };
      }
      if (weekday === 6) {
        // Sábado: dia útil só pro grupo que revezou nesse sábado específico.
        const grupoDoSabado = grupoQueTrabalhaNoSabado(fonte, dataKey);
        const entrada = fonte.revezamento_sabado_entrada || '08:00';
        const saida = fonte.revezamento_sabado_saida || '12:00';
        return {
          ehDiaUtil: grupoDoSabado === fonte.revezamento_grupo,
          entradaEsperadaMin: parseHHMM(entrada),
          saidaEsperadaMin: parseHHMM(saida),
          cargaEsperadaMin: calcularCargaEsperadaMinutos(entrada, saida, 0),
          almocoPadraoMin: 0,
          fonte,
        };
      }
      if (weekday === 1) {
        // Segunda: folga de compensação só pra quem trabalhou no sábado
        // imediatamente anterior (o outro grupo folgou no sábado e trabalha
        // normalmente nessa segunda).
        const sabadoAnterior = addDiasDateKey(dataKey, -2);
        const grupoDoSabadoAnterior = grupoQueTrabalhaNoSabado(fonte, sabadoAnterior);
        const folgaCompensatoria = grupoDoSabadoAnterior === fonte.revezamento_grupo;
        if (folgaCompensatoria) {
          return { ehDiaUtil: false, entradaEsperadaMin: 0, saidaEsperadaMin: 0, cargaEsperadaMin: 0, almocoPadraoMin: 0, fonte };
        }
        return { ehDiaUtil: true, ...ctx.jornadaPadrao, fonte };
      }
      // Terça a sexta: expediente normal pros dois grupos.
      return { ehDiaUtil: true, ...ctx.jornadaPadrao, fonte };
    }
    return { ehDiaUtil: ctx.diasTrabalho.has(weekday), ...ctx.jornadaPadrao, fonte };
  }

  const tolerancia = funcionario.tolerancia_minutos || 0;
  const verificarAtraso = funcionario.verificar_atraso !== false && funcionario.verificar_atraso !== 0;
  const verificarSaidaAntecipada =
    funcionario.verificar_saida_antecipada !== false && funcionario.verificar_saida_antecipada !== 0;

  // Agrupa registros por dia local (para exibição e para os checks de atraso/saída antecipada)
  const registrosComData = registros
    .map((r) => {
      const dt = new Date(r.data_hora_utc);
      return { ...r, dt, hora: localTimeStr(dt) };
    })
    .sort((a, b) => a.dt - b.dt);

  const porDia = new Map();
  for (const r of registrosComData) {
    const key = localDateKey(r.dt);
    if (!porDia.has(key)) porDia.set(key, []);
    porDia.get(key).push(r);
  }

  // Emparelha sessões de trabalho cronologicamente (funciona através da meia-noite)
  const { sessoes, diasInconsistentes } = montarSessoes(registrosComData, hojeKey);
  // Pra cada marcação que FECHA uma sessão, guarda em que dia essa sessão
  // COMEÇOU. Usado abaixo pra "saída antecipada" ignorar o fechamento de um
  // plantão/sobreaviso que começou de madrugada num dia diferente — comparar
  // esse horário com o fim do expediente normal não faz sentido.
  const diaInicioPorFimId = new Map();
  for (const s of sessoes) {
    if (s.fimId != null) diaInicioPorFimId.set(s.fimId, s.diaInicio);
  }
  const minutosPorDiaSessao = new Map();
  const diasComContinuacaoSeguinte = new Set(); // sessão iniciada nesse dia, mas que só termina no dia seguinte
  const diasQueRecebemContinuacao = new Set(); // dia que só tem a "cauda" (saída) de uma sessão iniciada no dia anterior
  for (const s of sessoes) {
    minutosPorDiaSessao.set(s.diaInicio, (minutosPorDiaSessao.get(s.diaInicio) || 0) + s.minutos);
    const diaFim = localDateKey(s.fim);
    if (diaFim !== s.diaInicio) {
      diasComContinuacaoSeguinte.add(s.diaInicio);
      diasQueRecebemContinuacao.add(diaFim);
    }
  }

  const dias = [];
  const totais = {
    minutosTrabalhados: 0,
    minutosAtraso: 0,
    minutosSaidaAntecipada: 0,
    minutosExtras: 0,
    diasComFalta: 0,
    diasTrabalhados: 0,
    diasUteisNoPeriodo: 0,
    diasComInconsistencia: 0,
  };

  for (const dataKey of dateKeyRange(inicioKey, fimKey)) {
    const weekday = weekdayOfDateKey(dataKey);
    const configBase = configDoDia(dataKey, weekday);
    const { entradaEsperadaMin, saidaEsperadaMin, cargaEsperadaMin, almocoPadraoMin } = configBase;
    // Feriado sobrescreve qualquer escala: o dia deixa de ter meta de horas
    // (igual uma folga), mesmo que fosse dia de trabalho normal ou dia de
    // plantão na escala 12x36.
    const feriado = feriados.has(dataKey);
    const ehDiaUtil = configBase.ehDiaUtil && !feriado;
    const eventosDoDia = porDia.get(dataKey) || [];

    const minutosTrabalhados = minutosPorDiaSessao.get(dataKey) || 0;
    const inconsistente = diasInconsistentes.has(dataKey);

    const primeiraEntrada = eventosDoDia.find((e) => e.tipo === 'entrada');
    // So considera, pra fins de "saída antecipada", uma saída que fecha uma
    // sessão iniciada NESSE MESMO DIA. Isso evita comparar o fechamento de um
    // plantão/sobreaviso que começou de madrugada no dia anterior (ou que só
    // termina de madrugada no dia seguinte) com o horário normal de saída do
    // expediente — que é o que gerava avisos de "saída antecipada" de
    // 15h/16h em dias com plantão, mesmo com as horas certas.
    const ultimaSaida = [...eventosDoDia]
      .reverse()
      .find((e) => e.tipo === 'saida' && !(diaInicioPorFimId.has(e.id) && diaInicioPorFimId.get(e.id) !== dataKey));

    let atrasoMin = 0;
    // Atraso/saída antecipada só fazem sentido em dia de trabalho — num dia de
    // folga não existe um horário esperado pra comparar.
    if (ehDiaUtil && verificarAtraso && primeiraEntrada) {
      const p = primeiraEntrada.hora.split(':').map(Number);
      const entradaRealMin = p[0] * 60 + p[1];
      if (entradaRealMin > entradaEsperadaMin + tolerancia) {
        atrasoMin = entradaRealMin - entradaEsperadaMin;
      }
    }

    let saidaAntecipadaMin = 0;
    if (ehDiaUtil && verificarSaidaAntecipada && ultimaSaida) {
      const p = ultimaSaida.hora.split(':').map(Number);
      const saidaRealMin = p[0] * 60 + p[1];
      if (saidaRealMin < saidaEsperadaMin - tolerancia) {
        saidaAntecipadaMin = saidaEsperadaMin - saidaRealMin;
      }
    }

    const isFuturo = dataKey > hojeKey;
    const falta = ehDiaUtil && eventosDoDia.length === 0 && !isFuturo;
    // Dia útil sem NENHUMA marcação: em vez de virar "Falta" automática, fica
    // "Pendente" até o admin classificar (folga/falta/atestado/férias/
    // esquecimento) — nada é descontado por conta disso sozinho.
    const pendenteClassificacao = falta;
    // Marcação batida num dia que NÃO era de trabalho (folga, revezamento,
    // feriado) — vale a pena o admin olhar, pode ser engano de escala ou
    // trabalho extra não previsto.
    const trabalhouEmFolga = !ehDiaUtil && eventosDoDia.length > 0;

    // ----- Almoço: detecta se foi tirado, reduzido, excedente ou precisa revisão -----
    // Observação importante: o pareamento de sessões (montarSessoes, acima) já
    // exclui corretamente da conta de minutosTrabalhados qualquer intervalo
    // entre "saída (intervalo)" e "retorno (intervalo)", seja ele curto, padrão
    // ou longo — ou seja, o almoço batido normalmente NUNCA precisa de ajuste
    // aqui. O que falta é apenas: (a) sinalizar quando o almoço não foi batido
    // (e, opcionalmente, descontar o padrão das horas desse dia) e (b) avisar
    // quando o intervalo batido foi mais curto/longo que o padrão, ou quando as
    // marcações de intervalo parecem um erro de toque (mesmo minuto da saída
    // final, por exemplo) — sem jamais alterar a conta de horas nesses casos.
    const saidaIntervaloEvento = eventosDoDia.find((e) => e.tipo === 'saida_intervalo');
    const retornoIntervaloEvento = eventosDoDia.find((e) => e.tipo === 'retorno_intervalo');
    let almocoNaoTirado = false;
    let almocoDescontadoAutomaticamente = false;
    let almocoReduzidoMin = 0;
    let almocoExcedenteMin = 0;
    let revisarIntervalo = false;
    let minutosTrabalhadosFinal = minutosTrabalhados;

    if (ehDiaUtil && almocoPadraoMin > 0 && eventosDoDia.length > 0 && !falta) {
      if (saidaIntervaloEvento && retornoIntervaloEvento) {
        const minSaidaInt = parseHHMM(saidaIntervaloEvento.hora);
        const minRetornoInt = parseHHMM(retornoIntervaloEvento.hora);
        const minSaidaFinal = ultimaSaida ? parseHHMM(ultimaSaida.hora) : null;
        const mesmoMinutoEntreSi = minSaidaInt === minRetornoInt;
        const colideComSaidaFinal =
          minSaidaFinal != null && (minSaidaInt === minSaidaFinal || minRetornoInt === minSaidaFinal);
        if (mesmoMinutoEntreSi || colideComSaidaFinal) {
          // Toques de intervalo no mesmo minuto um do outro (ou colidindo com a
          // saída final) quase sempre indicam toque errado, não um almoço de
          // fato — não ajusta horas, só sinaliza pro admin revisar.
          revisarIntervalo = true;
        } else {
          const gapMin = minRetornoInt - minSaidaInt;
          if (gapMin > 0 && gapMin < almocoPadraoMin) {
            almocoReduzidoMin = almocoPadraoMin - gapMin;
          } else if (gapMin > almocoPadraoMin) {
            almocoExcedenteMin = gapMin - almocoPadraoMin;
          }
        }
      } else if (!saidaIntervaloEvento && !retornoIntervaloEvento) {
        // Nenhum dos dois batido: colaborador trabalhou o período todo sem
        // registrar o intervalo (ou de fato não parou pra almoçar).
        almocoNaoTirado = true;
        if (configBase.fonte.desconta_almoco_quando_nao_bate) {
          minutosTrabalhadosFinal = Math.max(0, minutosTrabalhadosFinal - almocoPadraoMin);
          almocoDescontadoAutomaticamente = true;
        }
      }
      // Se só um dos dois foi batido (saída OU retorno, mas não ambos), já cai
      // no fluxo existente de "marcação incompleta" (diasInconsistentes) — não
      // precisa de tratamento extra aqui.
    }

    const metaMinutos = ehDiaUtil ? cargaEsperadaMin : 0;
    // Hora extra: minutos trabalhados além da meta do dia. Em dias de folga
    // (meta = 0), tudo que for trabalhado conta como extra.
    const extraMin = Math.max(0, minutosTrabalhadosFinal - metaMinutos);

    if (ehDiaUtil && !isFuturo) totais.diasUteisNoPeriodo += 1;
    if (falta) totais.diasComFalta += 1;
    if (eventosDoDia.length > 0) totais.diasTrabalhados += 1;
    if (inconsistente) totais.diasComInconsistencia += 1;
    totais.minutosTrabalhados += minutosTrabalhadosFinal;
    totais.minutosAtraso += atrasoMin;
    totais.minutosSaidaAntecipada += saidaAntecipadaMin;
    totais.minutosExtras += extraMin;

    dias.push({
      data: dataKey,
      diaUtil: ehDiaUtil,
      feriado,
      eventos: eventosDoDia.map((e) => ({ id: e.id, tipo: e.tipo, label: TIPO_LABEL[e.tipo], hora: e.hora })),
      minutosTrabalhados: minutosTrabalhadosFinal,
      metaMinutos,
      continuaNoDiaSeguinte: diasComContinuacaoSeguinte.has(dataKey),
      continuacaoDoDiaAnterior: diasQueRecebemContinuacao.has(dataKey),
      atrasoMin,
      saidaAntecipadaMin,
      extraMin,
      falta,
      pendenteClassificacao,
      trabalhouEmFolga,
      inconsistente,
      almocoNaoTirado,
      almocoDescontadoAutomaticamente,
      almocoReduzidoMin,
      almocoExcedenteMin,
      revisarIntervalo,
    });
  }

  return { dias, totais };
}

module.exports = { calcularRelatorio, TIPO_LABEL };
