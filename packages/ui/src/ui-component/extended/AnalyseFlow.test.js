/** @jest-environment jsdom */
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import AnalyseFlow from './AnalyseFlow'
import chatflowsApi from '@/api/chatflows'

jest.mock('react-redux', () => ({ useDispatch: () => jest.fn() }))
jest.mock('@/store/actions', () => ({ enqueueSnackbar: jest.fn(), closeSnackbar: jest.fn(), SET_CHATFLOW: 'set' }))
jest.mock('@/utils/useNotifier', () => jest.fn())
jest.mock('@/api/chatflows', () => ({ updateChatflow: jest.fn() }))
jest.mock('@/views/canvas/CredentialInputHandler', () => () => null)
jest.mock('@/ui-component/tooltip/TooltipWithParser', () => ({ TooltipWithParser: () => null }))
jest.mock('@/ui-component/switch/Switch', () => ({ SwitchInput: () => null }))
jest.mock('@/ui-component/input/Input', () => ({ Input: () => null }))
jest.mock('@/ui-component/button/StyledButton', () => ({ StyledButton: 'button' }))

// The app uses Vite's automatic runtime. Babel's classic React preset needs the global in this test.
const previous = global.React
beforeAll(() => {
    global.React = React
})
afterAll(() => {
    global.React = previous
})
afterEach(() => {
    cleanup()
    jest.resetAllMocks()
})
const draw = (config) => render(<AnalyseFlow dialogProps={{ chatflow: { id: 'test', analytic: JSON.stringify(config) } }} />)
const other = { langSmith: { status: true, projectName: 'synthetic', credentialId: 'retain' } }
test('configured providers remain visible without offering the retired client', () => {
    draw(other)
    for (const label of ['LangSmith', 'LangFuse', 'Lunary', 'Arize', 'Phoenix', 'Opik']) expect(screen.getByText(label)).toBeTruthy()
    expect(screen.queryByText(/LangWatch/i)).toBeNull()
    expect(screen.getAllByText('ON')).toHaveLength(1)
    expect(chatflowsApi.updateChatflow).not.toHaveBeenCalled()
})
test.each([true, false])('legacy LangWatch flag %s stays readable and edits require Save', async (status) => {
    const legacy = { credentialId: 'preserve-this-reference', status }
    chatflowsApi.updateChatflow.mockResolvedValue({ data: { id: 'test' } })
    draw({ ...other, langWatch: legacy })
    expect(screen.getByRole('status').textContent).toMatch(/LangWatch is unavailable/)
    expect(screen.queryByText(legacy.credentialId)).toBeNull()
    expect(screen.getAllByText('ON')).toHaveLength(1)
    if (status) fireEvent.click(screen.getByRole('button', { name: 'Turn off saved setting' }))
    expect(screen.queryByRole('button', { name: 'Turn off saved setting' })).toBeNull()
    expect(chatflowsApi.updateChatflow).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(chatflowsApi.updateChatflow).toHaveBeenCalledTimes(1))
    const [id, payload] = chatflowsApi.updateChatflow.mock.calls[0]
    expect(id).toEqual('test')
    expect(JSON.parse(payload.analytic)).toEqual({ ...other, langWatch: { ...legacy, status: false } })
})
